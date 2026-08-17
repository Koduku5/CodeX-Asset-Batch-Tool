import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  AGENT_CHAT_SNAPSHOT_FILENAME,
  AgentChatSessionStoreError,
  createAgentChatSessionStore,
  validatePersistedAgentSession
} from '../src/server/codex-agent-chat-session-store.mjs';
import { writeJsonFileAtomic } from '../src/server/storage/atomic-json-file.mjs';

const runtimeConfig = {
  model: 'gpt-test', reasoningEffort: 'high', modelLabel: 'gpt-test',
  reasoningEffortLabel: 'high', source: 'local-codex-config'
};
const makeSession = ({ status = 'idle', updatedAt = '2026-08-09T00:00:01.000Z', text = '已完成检查' } = {}) => ({
  sessionId: 'chat-11111111-1111-4111-8111-111111111111',
  projectId: 'alpha',
  status,
  createdAt: '2026-08-09T00:00:00.000Z',
  updatedAt,
  runtimeConfig,
  messages: [{
    messageId: 'message-22222222-2222-4222-8222-222222222222',
    role: 'assistant', text, createdAt: updatedAt, proposal: null
  }],
  activities: [],
  error: null
});

test('project Agent chat store validates, bounds and forgets the latest snapshot', async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-agent-chat-store-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const store = createAgentChatSessionStore({ resolveProjectRoot: async () => root });

  await store.set({ projectId: 'alpha', session: makeSession({ status: 'running' }) });
  const recovered = await store.get({ projectId: 'alpha' });
  assert.equal(recovered.status, 'interrupted');
  assert.match(recovered.error, /服务重启/u);
  assert.equal(recovered.messages[0].text, '已完成检查');

  assert.throws(
    () => store.set({ projectId: 'beta', session: makeSession() }),
    (error) => error instanceof AgentChatSessionStoreError && error.code === 'AGENT_CHAT_PROJECT_MISMATCH'
  );
  assert.throws(
    () => validatePersistedAgentSession({ ...makeSession(), privateThreadId: 'secret' }),
    (error) => error instanceof AgentChatSessionStoreError && error.code === 'INVALID_AGENT_CHAT_SNAPSHOT'
  );
  assert.deepEqual(await store.forget({ projectId: 'alpha' }), { projectId: 'alpha', forgotten: true });
  assert.equal(await store.get({ projectId: 'alpha' }), null);
});

test('failed atomic install leaves the previous Agent chat snapshot readable', async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-agent-chat-atomic-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const stable = createAgentChatSessionStore({ resolveProjectRoot: async () => root });
  await stable.set({ projectId: 'alpha', session: makeSession({ text: '旧历史' }) });
  const target = path.join(root, '.ka', 'state', 'agent-chat', AGENT_CHAT_SNAPSHOT_FILENAME);
  const before = await readFile(target, 'utf8');
  const failing = createAgentChatSessionStore({
    resolveProjectRoot: async () => root,
    writeJson: (filename, value) => writeJsonFileAtomic(filename, value, {
      createToken: () => 'failed-install-token',
      renameImpl: async () => { throw new Error('install failed'); }
    })
  });

  await assert.rejects(
    () => failing.set({
      projectId: 'alpha',
      session: makeSession({ updatedAt: '2026-08-09T00:00:02.000Z', text: '不应安装的新历史' })
    }),
    /install failed/u
  );
  assert.equal(await readFile(target, 'utf8'), before);
  assert.equal((await stable.get({ projectId: 'alpha' })).messages[0].text, '旧历史');
});

test('legacy Agent chat snapshot is read once and retired by the next canonical write', async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-agent-chat-legacy-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const legacyRoot = path.join(root, 'cache');
  const legacyTarget = path.join(legacyRoot, AGENT_CHAT_SNAPSHOT_FILENAME);
  await mkdir(legacyRoot);
  await writeJsonFileAtomic(legacyTarget, {
    version: 1,
    session: makeSession({ text: '旧版历史' })
  });
  const store = createAgentChatSessionStore({ resolveProjectRoot: async () => root });

  assert.equal((await store.get({ projectId: 'alpha' })).messages[0].text, '旧版历史');
  await store.set({ projectId: 'alpha', session: makeSession({ text: '新版历史' }) });
  assert.equal((await store.get({ projectId: 'alpha' })).messages[0].text, '新版历史');
  await assert.rejects(readFile(legacyTarget, 'utf8'), (error) => error?.code === 'ENOENT');
  assert.ok(await readFile(path.join(root, '.ka', 'state', 'agent-chat', AGENT_CHAT_SNAPSHOT_FILENAME), 'utf8'));
});
