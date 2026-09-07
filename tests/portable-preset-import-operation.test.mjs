import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createServer } from 'vite';

import {
  applyRoutePresetImport,
  prepareRoutePresetImport,
} from '../src/ui/services/route-preset-import-operation.mjs';
import { decodePortablePresetText } from '../src/ui/services/portable-preset-import.mjs';
import { createPresetImportState } from '../src/ui/services/preset-import-state.mjs';

const projectRoot = fileURLToPath(new URL('..', import.meta.url));
const fixtureRoot = join(projectRoot, 'tests', 'fixtures', 'portable-presets');
const fixtureText = (name) => readFile(join(fixtureRoot, name), 'utf8');
const selectedFile = (name, text) => ({
  name,
  size: Buffer.byteLength(text, 'utf8'),
  text: async () => text,
});
const workspacePreset = (id = 'workspace', name = '本机工作设置') => ({
  id,
  name,
  revision: 1,
  source: '本机',
  updatedAt: '2026-08-27T00:00:00.000Z',
  templates: {},
  modules: [],
});

const makeHarness = (presets, activePresetId) => {
  const importState = createPresetImportState(presets, activePresetId);
  const calls = { activePreset: [], presetCommits: [], selectedModules: [] };
  return {
    calls,
    importState,
    apply(incoming) {
      return applyRoutePresetImport({
        incoming,
        importState,
        commitPresets(nextPresets) {
          calls.presetCommits.push(nextPresets);
          importState.commitPresets(nextPresets);
        },
        commitActivePresetId(nextId) {
          calls.activePreset.push(nextId);
          importState.commitActivePresetId(nextId);
        },
        selectModule(module) {
          calls.selectedModules.push(module);
        },
        nowIso: () => '2026-08-27T01:00:00.000Z',
      });
    },
  };
};

test('portable preset UI operation executes planning, both fences, atomic commit, and selection behavior', { timeout: 60_000 }, async (t) => {
  const cacheRoot = await mkdtemp(join(tmpdir(), 'preset-ui-vite-'));
  t.after(() => rm(cacheRoot, { recursive: true, force: true }));
  const vite = await createServer({
    appType: 'custom',
    configFile: false,
    logLevel: 'silent',
    root: projectRoot,
    cacheDir: cacheRoot,
    resolve: { alias: { '@': join(projectRoot, 'src', 'ui') } },
    server: { middlewareMode: true, watch: null },
  });
  try {
    const { planRouteImport } = await vite.ssrLoadModule(
      '/src/ui/features/prompt-studio/presets/route-import-planner.ts',
    );
    const [v1Text, v3Text, corruptText] = await Promise.all([
      fixtureText('state-v1.json'),
      fixtureText('state-v3.json'),
      fixtureText('corrupt.json'),
    ]);
    const v1State = JSON.parse(v1Text);
    const v3State = JSON.parse(v3Text);
    const multiStateText = JSON.stringify({
      version: 1,
      activePresetId: 'portable-v1',
      presets: [v1State.presets[0], v3State.presets[0]],
    });

    await t.test('no-conflict import plans and applies once while restoring v1 active preset and its module', async () => {
      const harness = makeHarness([workspacePreset()], 'workspace');
      const prepared = await prepareRoutePresetImport({
        files: [selectedFile('multi-v1.json', multiStateText)],
        importState: harness.importState,
        mode: 'preset',
        planRouteImport,
      });
      assert.equal(prepared.kind, 'ready');
      assert.deepEqual(prepared.batch.presets.map(({ identityMode, preset }) => [identityMode, preset.id]), [
        ['stable-id', 'portable-v1'],
        ['stable-id', 'portable-v3'],
      ]);
      assert.equal(prepared.batch.targetPresetId, 'portable-v1');

      const applied = harness.apply(prepared.batch);
      assert.equal(applied.kind, 'preset-applied');
      assert.equal(harness.calls.presetCommits.length, 1);
      assert.deepEqual(harness.importState.current().presets.map(({ id }) => id), [
        'workspace', 'portable-v1', 'portable-v3',
      ]);
      assert.deepEqual(harness.calls.activePreset, ['portable-v1']);
      assert.equal(harness.importState.current().activePresetId, 'portable-v1');
      assert.deepEqual(harness.calls.selectedModules.map((module) => module?.id), ['portable-v1-forest']);
    });

    await t.test('conflicts remain pending until confirmation, then use the second fence and one commit', async () => {
      const [decoded] = decodePortablePresetText(v1Text, 'state-v1.json');
      const stale = {
        ...structuredClone(decoded.preset),
        revision: 1,
        modules: decoded.preset.modules.map((module) => ({
          ...module,
          origin: { kind: 'stale-local-copy' },
        })),
      };
      const harness = makeHarness([workspacePreset(), stale], 'workspace');
      const prepared = await prepareRoutePresetImport({
        files: [selectedFile('state-v1.json', v1Text)],
        importState: harness.importState,
        mode: 'preset',
        planRouteImport,
      });
      assert.equal(prepared.kind, 'pending');
      assert.deepEqual(prepared.batch.conflictNames, ['冻结 V1 便携预设']);
      assert.equal(harness.calls.presetCommits.length, 0);
      assert.equal(harness.calls.selectedModules.length, 0);

      const applied = harness.apply(prepared.batch);
      assert.equal(applied.kind, 'preset-applied');
      assert.equal(harness.calls.presetCommits.length, 1);
      assert.equal(harness.importState.current().activePresetId, 'portable-v1');
      assert.equal(harness.calls.selectedModules[0]?.id, 'portable-v1-forest');
    });

    await t.test('a state change while file text is resolving fails the first fence with no import effects', async () => {
      let releaseRead;
      let markReadStarted;
      const readStarted = new Promise((resolve) => { markReadStarted = resolve; });
      const readGate = new Promise((resolve) => { releaseRead = resolve; });
      const delayedFile = {
        name: 'delayed-v1.json',
        size: Buffer.byteLength(v1Text, 'utf8'),
        async text() {
          markReadStarted();
          await readGate;
          return v1Text;
        },
      };
      const harness = makeHarness([
        workspacePreset(),
        workspacePreset('alternate', '另一个本机预设'),
      ], 'workspace');
      const preparation = prepareRoutePresetImport({
        files: [delayedFile],
        importState: harness.importState,
        mode: 'preset',
        planRouteImport,
      });
      await readStarted;
      harness.importState.commitActivePresetId('alternate');
      releaseRead();
      const prepared = await preparation;
      assert.deepEqual({ kind: prepared.kind, phase: prepared.phase }, {
        kind: 'stale', phase: 'parsing',
      });
      assert.equal(harness.calls.presetCommits.length, 0);
      assert.equal(harness.calls.activePreset.length, 0);
      assert.equal(harness.calls.selectedModules.length, 0);
    });

    await t.test('a state change while conflict review is open fails the confirmation fence', async () => {
      const [decoded] = decodePortablePresetText(v1Text, 'state-v1.json');
      const stale = { ...structuredClone(decoded.preset), revision: 1 };
      const harness = makeHarness([
        workspacePreset(),
        workspacePreset('alternate', '另一个本机预设'),
        stale,
      ], 'workspace');
      const prepared = await prepareRoutePresetImport({
        files: [selectedFile('state-v1.json', v1Text)],
        importState: harness.importState,
        mode: 'preset',
        planRouteImport,
      });
      assert.equal(prepared.kind, 'pending');
      harness.importState.commitActivePresetId('alternate');

      const applied = harness.apply(prepared.batch);
      assert.deepEqual({ kind: applied.kind, phase: applied.phase }, {
        kind: 'stale', phase: 'confirmation',
      });
      assert.equal(harness.calls.presetCommits.length, 0);
      assert.equal(harness.calls.activePreset.length, 0);
      assert.equal(harness.calls.selectedModules.length, 0);
    });

    await t.test('identical local presets restore only the v1 active selection and module', async () => {
      const decoded = decodePortablePresetText(multiStateText, 'multi-v1.json');
      const harness = makeHarness([
        workspacePreset(),
        ...decoded.map(({ preset }) => preset),
      ], 'workspace');
      const prepared = await prepareRoutePresetImport({
        files: [selectedFile('multi-v1.json', multiStateText)],
        importState: harness.importState,
        mode: 'preset',
        planRouteImport,
      });
      assert.equal(prepared.kind, 'ready');
      assert.deepEqual(prepared.batch.presets, []);
      assert.equal(prepared.batch.targetPresetId, 'portable-v1');

      const applied = harness.apply(prepared.batch);
      assert.equal(applied.kind, 'preset-selection-restored');
      assert.equal(harness.calls.presetCommits.length, 0);
      assert.deepEqual(harness.calls.activePreset, ['portable-v1']);
      assert.deepEqual(harness.calls.selectedModules.map((module) => module?.id), ['portable-v1-forest']);
    });

    await t.test('state identity and explicit active selection survive a same-name package in either order', async () => {
      const packageArtifact = JSON.parse(await fixtureText('preset-package-v1.json'));
      packageArtifact.preset.name = v1State.presets[0].name;
      const packageText = JSON.stringify(packageArtifact);
      for (const files of [
        [selectedFile('package.json', packageText), selectedFile('state-v1.json', v1Text)],
        [selectedFile('state-v1.json', v1Text), selectedFile('package.json', packageText)],
      ]) {
        const harness = makeHarness([structuredClone(v1State.presets[0])], 'portable-v1');
        const prepared = await prepareRoutePresetImport({
          files,
          importState: harness.importState,
          mode: 'preset',
          planRouteImport,
        });
        assert.equal(prepared.kind, 'ready');
        assert.deepEqual(prepared.batch.protectedPresetIds, ['portable-v1']);
        assert.equal(prepared.batch.targetPresetId, 'portable-v1');
        const applied = harness.apply(prepared.batch);
        assert.equal(applied.kind, 'preset-applied');
        assert.deepEqual(new Set(harness.importState.current().presets.map(({ id }) => id)), new Set([
          'portable-v1',
          'portable-package-v1',
        ]));
        assert.equal(harness.importState.current().activePresetId, 'portable-v1');
      }
    });

    await t.test('planning and pre-commit validation errors perform zero partial updates', async () => {
      const parsingHarness = makeHarness([workspacePreset()], 'workspace');
      const parsing = await prepareRoutePresetImport({
        files: [selectedFile('corrupt.json', corruptText)],
        importState: parsingHarness.importState,
        mode: 'preset',
        planRouteImport,
      });
      assert.deepEqual({ kind: parsing.kind, phase: parsing.phase }, {
        kind: 'error', phase: 'planning',
      });
      assert.equal(parsingHarness.calls.presetCommits.length, 0);
      assert.equal(parsingHarness.calls.activePreset.length, 0);
      assert.equal(parsingHarness.calls.selectedModules.length, 0);

      const commitHarness = makeHarness([workspacePreset()], 'workspace');
      const prepared = await prepareRoutePresetImport({
        files: [selectedFile('state-v1.json', v1Text)],
        importState: commitHarness.importState,
        mode: 'preset',
        planRouteImport,
      });
      assert.equal(prepared.kind, 'ready');
      prepared.batch.presets[0].preset.revision = 0;
      const applied = commitHarness.apply(prepared.batch);
      assert.deepEqual({ kind: applied.kind, phase: applied.phase }, {
        kind: 'error', phase: 'preset-commit',
      });
      assert.equal(commitHarness.calls.presetCommits.length, 0);
      assert.equal(commitHarness.calls.activePreset.length, 0);
      assert.equal(commitHarness.calls.selectedModules.length, 0);
      assert.equal(commitHarness.importState.current().activePresetId, 'workspace');
      assert.deepEqual(commitHarness.importState.current().presets.map(({ id }) => id), ['workspace']);
    });
  } finally {
    await vite.close();
  }
});
