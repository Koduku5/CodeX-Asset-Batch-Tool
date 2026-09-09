import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  createPromptPresetStateStore,
  validatePromptPresetState
} from '../src/server/prompt-preset-state-store.mjs';
import { MAX_PROMPT_PRESET_NAME_LENGTH } from '../src/shared/prompt-preset-state-contract.mjs';
import {
  PromptPresetStateAdapter
} from '../src/ui/services/prompt-preset-state-adapter.mjs';
import {
  decodeStoredPresetState
} from '../src/ui/features/prompt-studio/presets/prompt-preset-codec.mjs';
import { createApplicationServer } from '../src/server/server.mjs';

const projectRoot = join(fileURLToPath(new URL('..', import.meta.url)));

const makeState = (revision = 1) => ({
  version: 1,
  activePresetId: 'workspace',
  presets: [{
    id: 'workspace',
    name: '本机工作设置',
    revision,
    source: '本机',
    updatedAt: '2026-08-09T00:00:00.000Z',
    templates: {},
    modules: []
  }]
});

test('prompt preset v1/v2/v3 payloads restore with their historical active-preset semantics', () => {
  const legacyTemplates = { anime: { character: { none: { promptFields: [{ label: '角色', value: '旧草稿' }] } } } };
  const presets = [
    { ...makeState(0).presets[0], revision: 0, templates: null },
    { ...makeState(2).presets[0], id: 'team', name: '团队预设', revision: '2', templates: {}, source: '导入' }
  ];

  const desktopV1 = decodeStoredPresetState({ version: 1, activePresetId: 'team', presets }, [], legacyTemplates);
  assert.equal(desktopV1.activePresetId, 'team');
  assert.equal(desktopV1.presets[0].revision, 1);
  assert.deepEqual(desktopV1.presets[0].templates, legacyTemplates);

  for (const version of [2, 3]) {
    const localState = decodeStoredPresetState({ version, activePresetId: 'team', presets }, [], legacyTemplates);
    assert.equal(localState.activePresetId, 'workspace');
    assert.equal(localState.presets[1].revision, 2);
  }
  assert.throws(() => decodeStoredPresetState({ version: 3, presets: [] }, [], legacyTemplates));
});

test('desktop preset state survives store recreation independently of the web origin port', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ka-preset-state-'));
  try {
    const firstLaunch = createPromptPresetStateStore({ softwareRoot: root });
    assert.equal(await firstLaunch.get(), null);
    await firstLaunch.set(makeState(7));

    const secondLaunch = createPromptPresetStateStore({ softwareRoot: root });
    assert.deepEqual(await secondLaunch.get(), makeState(7));
    const persisted = JSON.parse(await readFile(join(root, '.local', 'desktop', 'prompt-preset-state.v1.json'), 'utf8'));
    assert.equal(persisted.presets[0].revision, 7);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('desktop preset state rejects malformed, duplicate and oversized records', () => {
  assert.throws(
    () => validatePromptPresetState({ ...makeState(), activePresetId: 'missing' }),
    (error) => error.code === 'INVALID_PRESET_STATE'
  );
  assert.throws(
    () => validatePromptPresetState({ ...makeState(), presets: [makeState().presets[0], makeState().presets[0]] }),
    (error) => error.code === 'INVALID_PRESET_STATE'
  );
  const oversized = makeState();
  oversized.presets[0].source = 'x'.repeat(513);
  assert.throws(
    () => validatePromptPresetState(oversized),
    (error) => error.code === 'INVALID_PRESET_STATE'
  );
  const longName = makeState();
  longName.presets[0].name = 'x'.repeat(MAX_PROMPT_PRESET_NAME_LENGTH + 1);
  assert.throws(
    () => validatePromptPresetState(longName),
    (error) => error.code === 'INVALID_PRESET_STATE'
  );
});

test('prompt preset adapter loads and saves only validated desktop envelopes', async () => {
  const calls = [];
  const adapter = new PromptPresetStateAdapter({
    desktopBridge: {},
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const data = options.method === 'GET'
        ? { state: makeState(3) }
        : { saved: true, activePresetId: 'workspace' };
      return { ok: true, json: async () => ({ ok: true, data }) };
    }
  });
  assert.deepEqual(await adapter.load(), makeState(3));
  assert.equal((await adapter.save(makeState(4))).saved, true);
  assert.equal(calls[0].url, '/desktop/prompt-preset-state');
  assert.equal(calls[1].options.method, 'PUT');
  assert.deepEqual(JSON.parse(calls[1].options.body), { state: makeState(4) });
});

test('prompt preset adapter waits for pending writes before loading another workspace instance', async () => {
  const calls = [];
  let releaseSave;
  const saveResponse = new Promise((resolve) => { releaseSave = resolve; });
  const adapter = new PromptPresetStateAdapter({
    desktopBridge: {},
    fetchImpl: async (_url, options) => {
      calls.push(options.method);
      if (options.method === 'PUT') return saveResponse;
      return { ok: true, json: async () => ({ ok: true, data: { state: makeState(9) } }) };
    }
  });

  const save = adapter.save(makeState(9));
  const load = adapter.load();
  await Promise.resolve();
  assert.deepEqual(calls, ['PUT']);

  releaseSave({ ok: true, json: async () => ({ ok: true, data: { saved: true, activePresetId: 'workspace' } }) });
  await save;
  assert.deepEqual(await load, makeState(9));
  assert.deepEqual(calls, ['PUT', 'GET']);
});

test('desktop preset endpoint restores state after a new random-port server launch', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ka-preset-endpoint-'));
  const token = 'preset-state-test-capability-token-'.padEnd(64, 'x');
  const start = async () => {
    const server = createApplicationServer({
      desktopMode: true,
      capabilityToken: token,
      softwareMode: true,
      softwareRoot: root,
      engineRoot: join(projectRoot, 'engine'),
      skillsRoot: join(projectRoot, 'skills'),
      staticDirectory: join(projectRoot, 'dist', 'renderer')
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return { server, origin: `http://127.0.0.1:${server.address().port}` };
  };
  const stop = async (server) => {
    await server.shutdownTasks?.();
    server.closeIdleConnections?.();
    if (server.listening) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  };
  try {
    const first = await start();
    const write = await fetch(`${first.origin}/desktop/prompt-preset-state`, {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        origin: first.origin,
        'x-ka-desktop-token': token
      },
      body: JSON.stringify({ state: makeState(11) })
    });
    assert.equal(write.status, 200);
    await stop(first.server);

    const second = await start();
    const read = await fetch(`${second.origin}/desktop/prompt-preset-state`, {
      headers: { origin: second.origin, 'x-ka-desktop-token': token }
    });
    assert.equal(read.status, 200);
    const body = await read.json();
    assert.deepEqual(body.data.state, makeState(11));
    await stop(second.server);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('prompt preset UI exposes failed writes and explicit damaged-state recovery', async () => {
  const [hook, drawer, store, dialogs, banner] = await Promise.all([
    readFile(join(projectRoot, 'src', 'ui', 'features', 'prompt-studio', 'presets', 'use-prompt-preset-state.ts'), 'utf8'),
    readFile(join(projectRoot, 'src', 'ui', 'features', 'prompt-studio', 'prompt-studio-drawer.tsx'), 'utf8'),
    readFile(join(projectRoot, 'src', 'ui', 'features', 'prompt-studio', 'presets', 'prompt-preset-model.ts'), 'utf8'),
    readFile(join(projectRoot, 'src', 'ui', 'features', 'prompt-studio', 'presets', 'preset-management-dialogs.tsx'), 'utf8'),
    readFile(join(projectRoot, 'src', 'ui', 'features', 'prompt-studio', 'presets', 'preset-persistence-banner.tsx'), 'utf8')
  ]);
  assert.match(hook, /kind: "recovery-error"/u);
  assert.match(hook, /recoverPersistenceWithCurrentState/u);
  assert.match(hook, /const setActivePresetId[\s\S]{0,180}editGeneration\.current \+= 1[\s\S]{0,120}setActivePresetIdState/u);
  assert.match(hook, /kind: "error"[\s\S]*当前修改尚未写入磁盘/u);
  assert.match(hook, /createLatestPendingWrite\(async \(current: DesktopPresetSave\)/u);
  assert.match(hook, /promptPresetStateAdapter\.save\(current\.state\)/u);
  assert.match(hook, /desktopSaveCoordinator\.current\?\.enqueue\(save\)/u);
  assert.match(drawer, /<PresetPersistenceBanner\s+persistenceStatus=\{persistenceStatus\}[\s\S]{0,180}retryPersistence=\{retryPersistence\}\s+recoverPersistenceWithCurrentState=\{recoverPersistenceWithCurrentState\}/u);
  assert.match(banner, /onClick=\{recoverPersistenceWithCurrentState\}>用当前状态恢复/u);
  assert.match(banner, /onClick=\{retryPersistence\}>重试/u);
  assert.match(banner, /persistenceStatus\.kind === "recovery-error" &&/u);
  assert.match(store, /validatePromptPresetPersistence/u);
  assert.match(store, /TextEncoder/u);
  assert.match(dialogs, /maxLength=\{MAX_PROMPT_PRESET_NAME_LENGTH\}/u);
});
