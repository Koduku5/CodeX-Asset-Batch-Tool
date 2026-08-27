import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  PortablePresetImportError,
  commitPortablePresetImport,
  decodePortablePresetFiles,
  decodePortablePresetText,
  planPortablePresetImport,
  projectPortablePresetImport,
} from '../src/ui/services/portable-preset-import.mjs';
import {
  createRouteBranchFile,
  createRoutePresetPackage,
  parseRouteBranchFile,
} from '../src/ui/services/route-module-workbench.mjs';

const projectRoot = fileURLToPath(new URL('..', import.meta.url));
const fixtureRoot = join(projectRoot, 'tests', 'fixtures', 'portable-presets');
const fixtureText = (name) => readFile(join(fixtureRoot, name), 'utf8');
const selectedFile = async (name) => {
  const text = await fixtureText(name);
  return { name, size: Buffer.byteLength(text, 'utf8'), text: async () => text };
};
const workspacePreset = () => ({
  id: 'workspace',
  name: '本机工作设置',
  revision: 1,
  source: '本机',
  updatedAt: '2026-08-27T00:00:00.000Z',
  templates: {},
  modules: [],
});

test('frozen state v1/v2/v3 and preset-package v1 decode into current presets without losing metadata', async () => {
  const [v1] = decodePortablePresetText(await fixtureText('state-v1.json'), 'state-v1.json');
  assert.deepEqual(
    { id: v1.preset.id, name: v1.preset.name, revision: v1.preset.revision, source: v1.preset.source, updatedAt: v1.preset.updatedAt },
    {
      id: 'portable-v1',
      name: '冻结 V1 便携预设',
      revision: 7,
      source: '1.2.x desktop export',
      updatedAt: '2026-07-01T00:00:00.000Z',
    },
  );
  assert.equal(v1.preset.modules[0].classifier.definition, '当森林植被控制画面主要空间时使用。');
  assert.equal(v1.preset.modules[0].tests[0].expectedConditionId, 'portable-v1-forest');
  assert.deepEqual(v1.preset.modules[0].operations[0].phrases, [
    { phraseId: 'v1.canopy', value: '多层树冠形成纵深。' },
    { phraseId: 'v1.roots', value: '巨型板根稳定前景结构。' },
  ]);
  assert.equal(v1.preset.templates['cg|scene|none'].promptFields[0].value, '冻结的 V1 基础森林模板');

  const [v2] = decodePortablePresetText(await fixtureText('state-v2.json'), 'state-v2.json');
  assert.deepEqual(v2.preset.templates, {});
  assert.equal(v2.preset.id, 'portable-v2');
  assert.equal(v2.preset.revision, 3);
  assert.equal(v2.preset.modules[0].id, 'portable-v2-ruins');
  assert.equal(v2.preset.modules[0].operations[0].value, '破损拱券和坍塌墙体形成清晰层次。');

  const v2WithTemplates = JSON.parse(await fixtureText('state-v2.json'));
  v2WithTemplates.presets[0].templates = v1.preset.templates;
  v2WithTemplates.activePresetId = 'ignored-by-v2';
  const [decodedV2WithTemplates] = decodePortablePresetText(
    JSON.stringify(v2WithTemplates),
    'state-v2-with-templates.json',
  );
  assert.deepEqual(decodedV2WithTemplates.preset.templates, v1.preset.templates);

  const [v3] = decodePortablePresetText(await fixtureText('state-v3.json'), 'state-v3.json');
  assert.equal(v3.preset.id, 'portable-v3');
  assert.equal(v3.preset.revision, 11);
  assert.equal(v3.preset.modules[0].revision, 9);
  assert.equal(v3.preset.templates['live-action|prop|style'].promptFields[1].value, '磨砂金属与旧皮革');
  const v3WithLegacyActive = JSON.parse(await fixtureText('state-v3.json'));
  v3WithLegacyActive.activePresetId = 'ignored-by-v3';
  assert.equal(
    decodePortablePresetText(JSON.stringify(v3WithLegacyActive), 'state-v3-with-active.json')[0].preset.id,
    'portable-v3',
  );

  const [routePackage] = decodePortablePresetText(await fixtureText('preset-package-v1.json'), 'preset-package-v1.json');
  assert.equal(routePackage.preset.id, 'portable-package-v1');
  assert.equal(routePackage.preset.name, '冻结整套预设包');
  assert.equal(routePackage.preset.revision, 5);
  assert.equal(routePackage.preset.source, 'preset-package-v1.json');
  assert.equal(routePackage.preset.updatedAt, '2026-07-04T00:00:00.000Z');
  assert.equal(routePackage.preset.modules[0].operations[0].phrases[0].phraseId, 'package.identity');
});

test('one selected state file expands to multiple presets and preserves its active preset independently of order', async () => {
  const v1 = JSON.parse(await fixtureText('state-v1.json'));
  const v3 = JSON.parse(await fixtureText('state-v3.json'));
  const decoded = decodePortablePresetText(JSON.stringify({
    version: 1,
    activePresetId: 'portable-v1',
    presets: [v1.presets[0], v3.presets[0]],
  }), 'many.json');
  assert.deepEqual(decoded.map(({ fileName, presetIndex, presetId }) => ({ fileName, presetIndex, presetId })), [
    { fileName: 'many.json', presetIndex: 0, presetId: 'portable-v1' },
    { fileName: 'many.json', presetIndex: 1, presetId: 'portable-v3' },
  ]);
  assert.deepEqual(decoded.map(({ preferredActivePresetId }) => preferredActivePresetId), [
    'portable-v1',
    'portable-v1',
  ]);
  const plan = planPortablePresetImport(decoded, [workspacePreset()]);
  assert.deepEqual(plan.incoming.map(({ preset }) => preset.id), ['portable-v1', 'portable-v3']);
  assert.deepEqual([...plan.newNames], ['冻结 V1 便携预设', '冻结 V3 便携预设']);
  const projected = projectPortablePresetImport([workspacePreset()], plan.incoming, {
    preferredPresetId: decoded.at(-1).preferredActivePresetId,
  });
  assert.equal(projected.selectedPresetId, 'portable-v1');
});

test('state files preserve distinct stable IDs even when preset names normalize to the same value', async () => {
  const state = JSON.parse(await fixtureText('state-v1.json'));
  const makePreset = (id, name, moduleId) => {
    const preset = structuredClone(state.presets[0]);
    preset.id = id;
    preset.name = name;
    preset.modules[0].id = moduleId;
    preset.modules[0].tests[0].expectedConditionId = moduleId;
    preset.modules[0].origin.presetId = id;
    return preset;
  };
  const decoded = decodePortablePresetText(JSON.stringify({
    version: 1,
    activePresetId: 'duplicate-a',
    presets: [
      makePreset('duplicate-a', '重复 名称', 'duplicate-module-a'),
      makePreset('duplicate-b', '　重复　名称　', 'duplicate-module-b'),
    ],
  }), 'duplicate-names.json');
  assert.deepEqual(decoded.map(({ identityMode }) => identityMode), ['stable-id', 'stable-id']);

  const sameNameLocal = { ...workspacePreset(), id: 'duplicate-local', name: '重复 名称' };
  const plan = planPortablePresetImport(decoded, [sameNameLocal]);
  assert.deepEqual(plan.incoming.map(({ preset }) => preset.id), ['duplicate-a', 'duplicate-b']);
  assert.equal(plan.newNames.length, 2);
  const projected = projectPortablePresetImport([sameNameLocal], plan.incoming, {
    preferredPresetId: decoded.at(-1).preferredActivePresetId,
  });
  assert.deepEqual(projected.nextPresets.map(({ id }) => id), [
    'duplicate-local',
    'duplicate-a',
    'duplicate-b',
  ]);
  assert.equal(projected.selectedPresetId, 'duplicate-a');

  const staleSameNameLocals = decoded.map(({ preset }) => ({
    ...structuredClone(preset),
    revision: 1,
  }));
  const conflictPlan = planPortablePresetImport(decoded, staleSameNameLocals);
  assert.equal(conflictPlan.incoming.length, 2);
  assert.equal(conflictPlan.conflictNames.length, 2);
  assert.ok(conflictPlan.conflictNames.some((label) => label.includes('duplicate-a')));
  assert.ok(conflictPlan.conflictNames.some((label) => label.includes('duplicate-b')));

  const samePlan = planPortablePresetImport(
    decoded,
    decoded.map(({ preset }) => structuredClone(preset)),
  );
  assert.equal(samePlan.sameNames.length, 2);
});

test('state identity protects matching local IDs from package name fallback in either file order', async () => {
  const [stateRecord] = decodePortablePresetText(await fixtureText('state-v1.json'), 'state-v1.json');
  const [packageRecord] = decodePortablePresetText(
    await fixtureText('preset-package-v1.json'),
    'preset-package-v1.json',
  );
  packageRecord.preset.name = stateRecord.preset.name;
  const current = structuredClone(stateRecord.preset);
  for (const selected of [[packageRecord, stateRecord], [stateRecord, packageRecord]]) {
    const plan = planPortablePresetImport(selected, [current]);
    assert.deepEqual(plan.protectedPresetIds, [stateRecord.preset.id]);
    assert.equal(plan.preferredPresetId, stateRecord.preset.id);
    const projected = projectPortablePresetImport([current], plan.incoming, {
      preferredPresetId: plan.preferredPresetId,
      protectedPresetIds: plan.protectedPresetIds,
    });
    assert.deepEqual(new Set(projected.nextPresets.map(({ id }) => id)), new Set([
      stateRecord.preset.id,
      packageRecord.preset.id,
    ]));
    assert.equal(projected.selectedPresetId, stateRecord.preset.id);
  }
});

test('single preset packages still use normalized names as merge identity', async () => {
  const [incoming] = decodePortablePresetText(
    await fixtureText('preset-package-v1.json'),
    'preset-package-v1.json',
  );
  assert.equal(incoming.identityMode, 'id-or-name');
  const sameNameLocal = {
    ...workspacePreset(),
    id: 'local-package-copy',
    name: `  ${incoming.preset.name}  `,
  };
  const plan = planPortablePresetImport([incoming], [sameNameLocal]);
  const projected = projectPortablePresetImport([sameNameLocal], plan.incoming);
  assert.deepEqual(projected.nextPresets.map(({ id }) => id), [incoming.preset.id]);

  const duplicateNameLocals = [
    { ...sameNameLocal, id: 'local-package-copy-a' },
    { ...sameNameLocal, id: 'local-package-copy-b', name: `　${incoming.preset.name}　` },
  ];
  assert.throws(
    () => planPortablePresetImport([incoming], duplicateNameLocals),
    (error) => error instanceof PortablePresetImportError
      && error.issues.some(({ code }) => code === 'AMBIGUOUS_PRESET_IDENTITY'),
  );
});

test('module order alone does not turn an otherwise identical preset into a conflict', async () => {
  const [incoming] = decodePortablePresetText(await fixtureText('state-v1.json'), 'state-v1.json');
  const secondModule = structuredClone(incoming.preset.modules[0]);
  secondModule.id = 'portable-v1-forest-secondary';
  secondModule.displayName = '次要森林条件';
  secondModule.tests[0].id = 'v1-case-2';
  secondModule.tests[0].expectedConditionId = secondModule.id;
  incoming.preset.modules.push(secondModule);
  const reorderedLocal = {
    ...structuredClone(incoming.preset),
    modules: structuredClone(incoming.preset.modules).reverse(),
  };
  const plan = planPortablePresetImport([incoming], [reorderedLocal]);
  assert.deepEqual(plan.incoming, []);
  assert.deepEqual([...plan.conflictNames], []);
  assert.deepEqual([...plan.sameNames], [incoming.preset.name]);
});

test('official preset exports remain importable when origin carries extension metadata', async () => {
  const state = JSON.parse(await fixtureText('state-v1.json'));
  const module = structuredClone(state.presets[0].modules[0]);
  module.origin = { pluginId: 'external-plugin' };
  const artifact = createRoutePresetPackage({
    preset: { id: 'origin-roundtrip', name: '来源扩展往返', revision: 1 },
    templates: state.presets[0].templates,
    modules: [module],
    exportedAt: '2026-08-27T00:00:00.000Z',
  });
  const [decoded] = decodePortablePresetText(JSON.stringify(artifact), 'origin-roundtrip.json');
  assert.equal(decoded.preset.modules[0].origin.pluginId, 'external-plugin');
});

test('large valid presets do not re-parse the full template set for every module', { timeout: 1500 }, async () => {
  const state = JSON.parse(await fixtureText('state-v1.json'));
  const templateKeys = [
    'anime|character|none',
    'anime|creature|none',
    'anime|crowd|none',
    'anime|scene|none',
    'anime|prop|none',
    'cg|character|none',
    'cg|creature|none',
    'cg|scene|none',
  ];
  state.presets[0].templates = Object.fromEntries(templateKeys.map((key, index) => [key, {
    promptFields: [{ label: `Custom ${index}`, value: 'x'.repeat(64 * 1024) }],
    updatedAt: '2026-08-27T00:00:00.000Z',
  }]));
  const baseModule = state.presets[0].modules[0];
  state.presets[0].modules = Array.from({ length: 1000 }, (_, index) => {
    const module = structuredClone(baseModule);
    module.id = `scale-module-${index}`;
    module.displayName = `Scale module ${index}`;
    module.tests[0].id = `scale-case-${index}`;
    module.tests[0].expectedConditionId = module.id;
    return module;
  });
  const text = JSON.stringify(state);
  assert.ok(Buffer.byteLength(text, 'utf8') < 5 * 1024 * 1024);
  const startedAt = performance.now();
  const [decoded] = decodePortablePresetText(text, 'scale-state.json');
  assert.equal(decoded.preset.modules.length, 1000);
  assert.ok(performance.now() - startedAt < 1200);
});

test('planning validates the aggregate with the active ID restored from the last state file', () => {
  const limit = 4 * 1024 * 1024;
  const activeId = 'a';
  const lastId = 'b'.repeat(160);
  const makePreset = (id, name) => ({
    id,
    name,
    revision: 1,
    source: 's',
    updatedAt: '2026-01-01T00:00:00.000Z',
    templates: {},
    modules: [],
  });
  const active = {
    fileName: 'state.json',
    presetIndex: 0,
    presetId: activeId,
    preset: makePreset(activeId, 'Active'),
    identityMode: 'stable-id',
    preferredActivePresetId: activeId,
  };
  const last = {
    fileName: 'state.json',
    presetIndex: 1,
    presetId: lastId,
    preset: makePreset(lastId, 'Last'),
    identityMode: 'stable-id',
    preferredActivePresetId: activeId,
  };
  const current = makePreset('workspace', 'Workspace');
  let low = 0;
  let high = limit;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    current.templates = { padding: 'x'.repeat(middle) };
    const bytes = new TextEncoder().encode(JSON.stringify({
      version: 1,
      activePresetId: activeId,
      presets: [current, active.preset, last.preset],
    })).byteLength;
    if (bytes <= limit - 20) low = middle;
    else high = middle - 1;
  }
  current.templates = { padding: 'x'.repeat(low) };
  const plan = planPortablePresetImport([active, last], [current]);
  assert.equal(plan.preferredPresetId, activeId);
  assert.equal(
    projectPortablePresetImport([current], plan.incoming, {
      preferredPresetId: plan.preferredPresetId,
    }).selectedPresetId,
    activeId,
  );
});

test('portable planning does not discard imported IDs, names, revisions, or origin metadata as content-only duplicates', async () => {
  const [incoming] = decodePortablePresetText(await fixtureText('state-v1.json'), 'state-v1.json');
  const staleLocal = {
    ...incoming.preset,
    name: '旧本机名称',
    revision: 1,
    source: '旧本机来源',
    modules: incoming.preset.modules.map((module) => ({
      ...module,
      origin: { kind: 'stale-local-copy' },
    })),
  };
  const plan = planPortablePresetImport([incoming], [workspacePreset(), staleLocal]);
  assert.deepEqual(plan.incoming.map(({ preset }) => preset.id), ['portable-v1']);
  assert.deepEqual([...plan.conflictNames], ['冻结 V1 便携预设']);
  const projected = projectPortablePresetImport([workspacePreset(), staleLocal], plan.incoming);
  const imported = projected.nextPresets.find(({ id }) => id === 'portable-v1');
  assert.equal(imported.name, '冻结 V1 便携预设');
  assert.equal(imported.revision, 7);
  assert.deepEqual(imported.modules[0].origin, { kind: 'portable-export', presetId: 'portable-v1' });
});

test('corrupt, unknown-field, and one-bad-of-many files report exact contextual issues and abort the whole batch', async () => {
  const files = await Promise.all([
    selectedFile('corrupt.json'),
    selectedFile('unknown-field.json'),
    selectedFile('bad-one-of-many.json'),
  ]);
  await assert.rejects(
    () => decodePortablePresetFiles(files),
    (error) => {
      assert.ok(error instanceof PortablePresetImportError);
      for (const issue of error.issues) {
        assert.deepEqual(Object.keys(issue), ['fileName', 'presetIndex', 'presetId', 'code', 'path', 'message']);
      }
      assert.ok(error.issues.some((issue) => issue.fileName === 'corrupt.json'
        && issue.presetIndex === null && issue.presetId === null && issue.code === 'INVALID_JSON' && issue.path === '$'));
      assert.ok(error.issues.some((issue) => issue.fileName === 'unknown-field.json'
        && issue.presetIndex === 0 && issue.presetId === 'unknown-field-preset'
        && issue.code === 'UNKNOWN_FIELD' && issue.path === 'presets[0].legacyProjectPath'));
      assert.ok(error.issues.some((issue) => issue.fileName === 'bad-one-of-many.json'
        && issue.presetIndex === 1 && issue.presetId === 'bad-after-good'
        && issue.code === 'INVALID_PRESET_REVISION' && issue.path === 'presets[1].revision'));
      return true;
    },
  );
});

test('decode and aggregate failures happen before the single preset commit boundary', async () => {
  let setPresetsCalls = 0;
  let saveCalls = 0;
  const commit = () => {
    setPresetsCalls += 1;
    saveCalls += 1;
  };
  const badFile = await selectedFile('bad-one-of-many.json');
  await assert.rejects(async () => {
    const decoded = await decodePortablePresetFiles([badFile]);
    const plan = planPortablePresetImport(decoded, [workspacePreset()]);
    commitPortablePresetImport([workspacePreset()], plan.incoming, commit);
  }, PortablePresetImportError);
  assert.deepEqual({ setPresetsCalls, saveCalls }, { setPresetsCalls: 0, saveCalls: 0 });

  const tooMany = Array.from({ length: 1000 }, (_, index) => ({
    ...workspacePreset(),
    id: `existing-${index}`,
    name: `现有预设 ${index}`,
  }));
  const [incoming] = decodePortablePresetText(await fixtureText('state-v2.json'), 'state-v2.json');
  assert.throws(
    () => commitPortablePresetImport(tooMany, [incoming], commit),
    (error) => error instanceof PortablePresetImportError
      && error.issues.some(({ code }) => code === 'PRESET_COUNT_LIMIT'),
  );
  assert.deepEqual({ setPresetsCalls, saveCalls }, { setPresetsCalls: 0, saveCalls: 0 });
});

test('preset count budgets fail closed before oversized state traversal or cross-file planning', async () => {
  const oversizedState = JSON.stringify({
    version: 3,
    presets: Array.from({ length: 1001 }, () => ({})),
  });
  assert.throws(
    () => decodePortablePresetText(oversizedState, 'oversized-state.json'),
    (error) => error instanceof PortablePresetImportError
      && error.issues.some(({ code, path, presetIndex }) => (
        code === 'PRESET_COUNT_LIMIT' && path === 'presets' && presetIndex === null
      )),
  );

  const minimalPreset = (index) => ({
    id: `selected-${index}`,
    name: `所选预设 ${index}`,
    revision: 1,
    source: 'count-budget-test',
    updatedAt: '2026-08-27T00:00:00.000Z',
    templates: {},
    modules: [],
  });
  const firstText = JSON.stringify({
    version: 3,
    presets: Array.from({ length: 1000 }, (_, index) => minimalPreset(index)),
  });
  const secondText = JSON.stringify({ version: 3, presets: [minimalPreset(1000)] });
  let unreadFileReads = 0;
  await assert.rejects(
    () => decodePortablePresetFiles([
      { name: 'first.json', size: Buffer.byteLength(firstText), text: async () => firstText },
      { name: 'second.json', size: Buffer.byteLength(secondText), text: async () => secondText },
      { name: 'must-not-read.json', size: 2, text: async () => { unreadFileReads += 1; return '{}' } },
    ]),
    (error) => error instanceof PortablePresetImportError
      && error.issues.some(({ code, fileName }) => code === 'PRESET_COUNT_LIMIT' && fileName === 'second.json'),
  );
  assert.equal(unreadFileReads, 0);

  assert.throws(
    () => planPortablePresetImport(Array.from({ length: 1001 }, () => ({})), []),
    (error) => error instanceof PortablePresetImportError
      && error.issues.some(({ code }) => code === 'PRESET_COUNT_LIMIT'),
  );

  let excessiveFileReads = 0;
  await assert.rejects(
    () => decodePortablePresetFiles(Array.from({ length: 1001 }, (_, index) => ({
      name: `file-${index}.json`,
      size: 2,
      text: async () => { excessiveFileReads += 1; return '{}' },
    }))),
    (error) => error instanceof PortablePresetImportError
      && error.issues.some(({ code }) => code === 'PORTABLE_FILE_COUNT_LIMIT'),
  );
  assert.equal(excessiveFileReads, 0);
});

test('aggregate serialized-size limits are checked against the projected state before mutation', () => {
  const current = workspacePreset();
  current.templates = { oversized: { promptFields: [{ label: 'Scene/backdrop', value: 'x'.repeat(4 * 1024 * 1024) }], updatedAt: current.updatedAt } };
  const incoming = { ...workspacePreset(), id: 'small-import', name: '小预设', source: 'small.json' };
  assert.throws(
    () => projectPortablePresetImport([current], [incoming]),
    (error) => error instanceof PortablePresetImportError
      && error.issues.some(({ code }) => code === 'PRESET_STATE_TOO_LARGE'),
  );
});

test('portable import reads only explicitly selected files and never consults old project presets or host templates', async () => {
  const oldRoot = await mkdtemp(join(tmpdir(), 'ka-old-preset-project-'));
  const oldPresetDirectory = join(oldRoot, '.local', 'prompt-presets');
  await mkdir(oldPresetDirectory, { recursive: true });
  await writeFile(join(oldPresetDirectory, 'should-never-load.json'), await fixtureText('state-v1.json'), 'utf8');
  const previousDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    get() { throw new Error('portable decoder must not read host templates'); },
  });
  try {
    const decoded = await decodePortablePresetFiles([await selectedFile('state-v2.json')]);
    assert.deepEqual(decoded.map(({ presetId }) => presetId), ['portable-v2']);
    assert.deepEqual(decoded[0].preset.templates, {});
    const decoderSource = await readFile(join(projectRoot, 'src', 'ui', 'services', 'portable-preset-import', 'decoder.mjs'), 'utf8');
    assert.doesNotMatch(decoderSource, /localStorage|readLegacyTemplateDrafts|projectRoot|readdir|readFile/u);
  } finally {
    if (previousDescriptor) Object.defineProperty(globalThis, 'localStorage', previousDescriptor);
    else delete globalThis.localStorage;
    await rm(oldRoot, { recursive: true, force: true });
  }
});

test('portable preset entry rejects branch artifacts while the existing branch exchange lane remains readable', async () => {
  const v1 = JSON.parse(await fixtureText('state-v1.json'));
  const branchFile = createRouteBranchFile({
    module: v1.presets[0].modules[0],
    exportedAt: '2026-07-07T00:00:00.000Z',
  });
  assert.equal(parseRouteBranchFile(branchFile).module.id, 'portable-v1-forest');
  assert.throws(
    () => decodePortablePresetText(JSON.stringify(branchFile), 'branch.json'),
    (error) => error instanceof PortablePresetImportError
      && error.issues[0].code === 'WRONG_ARTIFACT_KIND',
  );
  const plannerSource = await readFile(join(projectRoot, 'src', 'ui', 'features', 'prompt-studio', 'presets', 'route-import-planner.ts'), 'utf8');
  assert.match(plannerSource, /parseRouteExchangeArtifact/u);
  assert.match(plannerSource, /artifact\.type === "branch-file"/u);
});
