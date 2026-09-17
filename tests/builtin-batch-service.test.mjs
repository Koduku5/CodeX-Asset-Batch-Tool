import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  BuiltinBatchServiceError,
  createBuiltinBatchService
} from '../src/server/builtin-batch-service.mjs';
import {
  makeFrozenCandidateFingerprint
} from '../engine/scripts/lib/image_queue_candidate_snapshot.mjs';

const SHEETS = ['角色', '生物', '群演', '场景', '道具'];
const makeRequest = () => ({
  version: 3,
  completionPolicy: 'incremental',
  promptPresetId: 'workspace',
  styleId: 'cg',
  generationLimit: 5,
  builtinConcurrency: 3,
  enabledSheets: [...SHEETS],
  referenceModeBySheet: Object.fromEntries(SHEETS.map((sheet) => [sheet, 'style'])),
  referenceIdsBySheet: Object.fromEntries(SHEETS.map((sheet) => [sheet, []])),
  promptOverridesBySheet: Object.fromEntries(SHEETS.map((sheet) => [sheet, null]))
});

const makeFixture = async ({
  createClassificationSession,
  freezeCandidateSnapshot,
  readCandidateSnapshot,
  selectClassificationScope,
  clock = () => new Date('2026-08-04T01:02:03.000Z')
} = {}) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-batch-service-'));
  const projects = new Map();
  for (const projectId of ['project-a', 'project-b']) {
    const projectRoot = join(root, projectId);
    await mkdir(join(projectRoot, 'cache'), { recursive: true });
    projects.set(projectId, projectRoot);
  }
  const references = [{
    referenceId: `ref-${'a'.repeat(64)}`,
    styleId: 'cg',
    sheetName: '场景',
    path: `cache/内置参考图/cg/场景/${'b'.repeat(64)}.png`,
    sourceName: '森林.png',
    size: 100,
    sha256: 'b'.repeat(64)
  }];
  const runtime = {
    makeBuiltinRouteFingerprintsBySheet: (batch) => Object.fromEntries(batch.enabledSheets.map((sheet) => [sheet, 'c'.repeat(64)])),
    makeFrozenBuiltinPromptPreset: (fields) => ({ ...fields, version: 9 }),
    validateBuiltinPromptPreset: (preset) => preset.version === 9,
    builtinPromptPresetMatchesCatalog: () => true,
    makeBuiltinPromptSpec: (_definition, _preset, item) => ({ status: 'configured', message: '', sheetName: item.sheetName }),
    makeCustomFieldSchemaFingerprint: (labels) => `${labels.length}`.padStart(64, '0')
  };
  const serviceOptions = {
    resolveProjectRoot: async (projectId) => ({ rootPath: projects.get(projectId) }),
    materializeProjectRuntime: async () => ({ scriptsRoot: join(root, 'scripts') }),
    referenceStore: { listImages: async ({ projectId }) => projectId === 'project-a' ? references : [] },
    getCatalog: async () => ({ catalog: true }),
    getPipelineRuntime: async () => runtime,
    makeCatalogFingerprint: () => 'd'.repeat(64),
    resolvePromptTemplate: (_catalog, { asset }) => ({ promptFields: [{ label: 'Asset type', value: asset }] }),
    compileLegacyDefinition: () => ({ definition: true }),
    ...(createClassificationSession ? { createClassificationSession } : {}),
    ...(freezeCandidateSnapshot ? { freezeCandidateSnapshot } : {}),
    ...(readCandidateSnapshot ? { readCandidateSnapshot } : {}),
    ...(selectClassificationScope ? { selectClassificationScope } : {}),
    clock
  };
  const createService = () => createBuiltinBatchService(serviceOptions);
  const service = createService();
  return { root, projects, references, service, createService };
};

test('builtin batch configuration writes a valid v9 preset with completion policy and normal-worker concurrency', async (t) => {
  const fixture = await makeFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const request = makeRequest();
  request.referenceIdsBySheet['场景'] = [fixture.references[0].referenceId];
  const summary = await fixture.service.savePreset({ projectId: 'project-a', configuration: request });
  assert.deepEqual(summary.referenceCountsBySheet, { 角色: 0, 生物: 0, 群演: 0, 场景: 1, 道具: 0 });
  assert.deepEqual(summary.selectedReferenceIdsBySheet, { 角色: [], 生物: [], 群演: [], 场景: [fixture.references[0].referenceId], 道具: [] });
  assert.equal(summary.confirmedAt, '2026-08-04T01:02:03.000Z');
  assert.equal(Object.hasOwn(summary, 'promptOverridesBySheet'), false);

  const preset = JSON.parse(await readFile(join(fixture.projects.get('project-a'), 'cache', 'screenplay', '内置提示词预设.json'), 'utf8'));
  assert.equal(preset.version, 9);
  assert.equal(preset.completionPolicy, 'incremental');
  assert.equal(preset.builtinConcurrency, 3);
  assert.equal(preset.promptPresetId, 'workspace');
  assert.equal(preset.referencesBySheet['场景'][0].path, fixture.references[0].path);
  assert.equal(preset.promptOverridesBySheet['场景'].routeMode, 'reference');
  assert.match(preset.promptOverridesBySheet['场景'].promptText, /^Asset type: 场景$/u);
  assert.equal(await fixture.service.readPreset({ projectId: 'project-b' }), null);
  const loaded = await fixture.service.readPreset({ projectId: 'project-a' });
  assert.equal(loaded.styleId, 'cg');
  assert.deepEqual(loaded.selectedReferenceIdsBySheet['场景'], [fixture.references[0].referenceId]);
});

test('pending rebuild preset stays isolated until the old queue has safely closed', async (t) => {
  const fixture = await makeFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  await fixture.service.savePreset({ projectId: 'project-a', configuration: makeRequest() });
  const rebuild = { ...makeRequest(), completionPolicy: 'rebuild', generationLimit: 37 };
  const pending = await fixture.service.savePreset({
    projectId: 'project-a', configuration: rebuild, activation: 'pending'
  });
  assert.equal(pending.completionPolicy, 'rebuild');
  assert.equal((await fixture.service.readPreset({ projectId: 'project-a' })).generationLimit, 5);
  assert.equal((await fixture.service.readPendingPreset({ projectId: 'project-a' })).generationLimit, 37);
  await fixture.service.activatePendingPreset({
    projectId: 'project-a', expectedConfirmedAt: pending.confirmedAt
  });
  const activated = await fixture.service.readPreset({ projectId: 'project-a' });
  assert.equal(activated.completionPolicy, 'rebuild');
  assert.equal(activated.generationLimit, 37);
  assert.equal(await fixture.service.readPendingPreset({ projectId: 'project-a' }), null);
});

test('pending rebuild seals one immutable run snapshot and preserves later pending edits', async (t) => {
  const timestamps = [
    '2026-08-04T01:02:03.000Z',
    '2026-08-04T01:02:04.000Z',
    '2026-08-04T01:02:05.000Z',
    '2026-08-04T01:02:06.000Z'
  ];
  let tick = 0;
  const fixture = await makeFixture({
    clock: () => new Date(timestamps[Math.min(tick++, timestamps.length - 1)])
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  await fixture.service.savePreset({ projectId: 'project-a', configuration: makeRequest() });
  const firstRebuild = {
    ...makeRequest(), completionPolicy: 'rebuild', promptPresetId: 'sealed-rebuild', generationLimit: 37
  };
  const pending = await fixture.service.savePreset({
    projectId: 'project-a', configuration: firstRebuild, activation: 'pending'
  });
  const pendingRunId = `builtin-run-${'a'.repeat(32)}`;
  const sealed = await fixture.service.sealPendingRebuildPreset({
    projectId: 'project-a',
    pendingRunId,
    expectedConfirmedAt: pending.confirmedAt
  });
  assert.equal(sealed.pendingRunId, pendingRunId);
  assert.equal(sealed.preset.generationLimit, 37);
  assert.equal(sealed.configBasis.promptPresetId, 'sealed-rebuild');
  assert.equal(sealed.configBasis.confirmedAt, pending.confirmedAt);
  assert.equal(Object.isFrozen(sealed.preset), true);
  assert.equal(Object.isFrozen(sealed.preset.referencesBySheet), true);
  for (const key of [
    'basePromptFingerprint', 'styleFingerprint', 'referenceFingerprint', 'batchFingerprint'
  ]) assert.match(sealed.configBasis[key], /^[a-f0-9]{64}$/u);
  const repeatedSeal = await fixture.service.sealPendingRebuildPreset({
    projectId: 'project-a',
    pendingRunId,
    expectedConfirmedAt: pending.confirmedAt
  });
  assert.equal(repeatedSeal.configBasis.batchFingerprint, sealed.configBasis.batchFingerprint);

  const nextDraft = {
    ...makeRequest(), completionPolicy: 'rebuild', promptPresetId: 'next-draft', generationLimit: 99
  };
  const savedNextDraft = await fixture.service.savePreset({
    projectId: 'project-a', configuration: nextDraft, activation: 'pending'
  });
  const reread = await fixture.service.readSealedRebuildPreset({
    projectId: 'project-a',
    pendingRunId,
    expectedBatchFingerprint: sealed.configBasis.batchFingerprint
  });
  assert.equal(reread.preset.generationLimit, 37);
  await fixture.service.activateSealedRebuildPreset({
    projectId: 'project-a',
    pendingRunId,
    expectedBatchFingerprint: sealed.configBasis.batchFingerprint
  });
  assert.equal((await fixture.service.readPreset({ projectId: 'project-a' })).generationLimit, 37);
  assert.equal(
    (await fixture.service.readPendingPreset({ projectId: 'project-a' })).confirmedAt,
    savedNextDraft.confirmedAt
  );
  assert.equal((await fixture.service.readPendingPreset({ projectId: 'project-a' })).generationLimit, 99);
});

test('one pendingRunId cannot be rebound to a different rebuild preset', async (t) => {
  const timestamps = [
    '2026-08-04T01:02:03.000Z',
    '2026-08-04T01:02:04.000Z',
    '2026-08-04T01:02:05.000Z',
    '2026-08-04T01:02:06.000Z'
  ];
  let tick = 0;
  const fixture = await makeFixture({
    clock: () => new Date(timestamps[Math.min(tick++, timestamps.length - 1)])
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const pendingRunId = `builtin-run-${'b'.repeat(32)}`;
  const first = await fixture.service.savePreset({
    projectId: 'project-a',
    configuration: { ...makeRequest(), completionPolicy: 'rebuild', generationLimit: 3 },
    activation: 'pending'
  });
  await fixture.service.sealPendingRebuildPreset({
    projectId: 'project-a', pendingRunId, expectedConfirmedAt: first.confirmedAt
  });
  const second = await fixture.service.savePreset({
    projectId: 'project-a',
    configuration: { ...makeRequest(), completionPolicy: 'rebuild', generationLimit: 4 },
    activation: 'pending'
  });
  await assert.rejects(
    fixture.service.sealPendingRebuildPreset({
      projectId: 'project-a', pendingRunId, expectedConfirmedAt: second.confirmedAt
    }),
    (error) => error instanceof BuiltinBatchServiceError
      && error.code === 'SEALED_REBUILD_PRESET_CONFLICT'
  );
  assert.equal((await fixture.service.readSealedRebuildPreset({
    projectId: 'project-a', pendingRunId
  })).preset.generationLimit, 3);
});

test('immutable rebuild decisions make cancellation and activation mutually exclusive', async (t) => {
  const fixture = await makeFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  await fixture.service.savePreset({
    projectId: 'project-a',
    configuration: { ...makeRequest(), generationLimit: 1 }
  });
  const pending = await fixture.service.savePreset({
    projectId: 'project-a',
    configuration: { ...makeRequest(), completionPolicy: 'rebuild', generationLimit: 8 },
    activation: 'pending'
  });
  const cancelledRunId = `builtin-run-${'d'.repeat(32)}`;
  const cancelled = await fixture.service.sealPendingRebuildPreset({
    projectId: 'project-a',
    pendingRunId: cancelledRunId,
    expectedConfirmedAt: pending.confirmedAt
  });
  await fixture.service.cancelSealedRebuildPreset({
    projectId: 'project-a',
    pendingRunId: cancelledRunId
  });
  await assert.rejects(
    fixture.service.activateSealedRebuildPreset({
      projectId: 'project-a',
      pendingRunId: cancelledRunId,
      expectedBatchFingerprint: cancelled.configBasis.batchFingerprint
    }),
    (error) => error instanceof BuiltinBatchServiceError
      && error.code === 'SEALED_REBUILD_CANCELLED'
  );
  assert.equal((await fixture.service.readPreset({ projectId: 'project-a' })).generationLimit, 1);

  const activatedRunId = `builtin-run-${'e'.repeat(32)}`;
  const activated = await fixture.service.sealPendingRebuildPreset({
    projectId: 'project-a',
    pendingRunId: activatedRunId,
    expectedConfirmedAt: pending.confirmedAt
  });
  await fixture.service.activateSealedRebuildPreset({
    projectId: 'project-a',
    pendingRunId: activatedRunId,
    expectedBatchFingerprint: activated.configBasis.batchFingerprint
  });
  await assert.rejects(
    fixture.service.cancelSealedRebuildPreset({
      projectId: 'project-a',
      pendingRunId: activatedRunId
    }),
    (error) => error instanceof BuiltinBatchServiceError
      && error.code === 'SEALED_REBUILD_ACTIVATION_COMMITTED'
  );
  assert.equal((await fixture.service.readPreset({ projectId: 'project-a' })).generationLimit, 8);
});

test('lost activation receipt fails closed without inventing either decision', async (t) => {
  const fixture = await makeFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  await fixture.service.savePreset({
    projectId: 'project-a',
    configuration: { ...makeRequest(), generationLimit: 1 }
  });
  const pending = await fixture.service.savePreset({
    projectId: 'project-a',
    configuration: { ...makeRequest(), completionPolicy: 'rebuild', generationLimit: 12 },
    activation: 'pending'
  });
  const pendingRunId = `builtin-run-${'f'.repeat(32)}`;
  const sealed = await fixture.service.sealPendingRebuildPreset({
    projectId: 'project-a', pendingRunId, expectedConfirmedAt: pending.confirmedAt
  });
  await fixture.service.activateSealedRebuildPreset({
    projectId: 'project-a',
    pendingRunId,
    expectedBatchFingerprint: sealed.configBasis.batchFingerprint
  });
  const sealedTarget = join(
    fixture.projects.get('project-a'),
    '.ka', 'state', 'prompt-studio', 'pending-rebuild-presets',
    `${pendingRunId}.v1.json`
  );
  await rm(`${sealedTarget}.decision.v1.json`, { force: true });

  await assert.rejects(
    fixture.service.cancelSealedRebuildPreset({ projectId: 'project-a', pendingRunId }),
    (error) => error instanceof BuiltinBatchServiceError
      && error.code === 'SEALED_REBUILD_DECISION_INDETERMINATE'
  );
  assert.equal((await fixture.service.readPreset({ projectId: 'project-a' })).generationLimit, 12);
});

test('an identical preexisting active preset never invents an activation decision', async (t) => {
  const fixture = await makeFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const identical = {
    ...makeRequest(), completionPolicy: 'rebuild', generationLimit: 15
  };
  await fixture.service.savePreset({ projectId: 'project-a', configuration: identical });
  const pending = await fixture.service.savePreset({
    projectId: 'project-a', configuration: identical, activation: 'pending'
  });
  const pendingRunId = `builtin-run-${'3'.repeat(32)}`;
  await fixture.service.sealPendingRebuildPreset({
    projectId: 'project-a', pendingRunId, expectedConfirmedAt: pending.confirmedAt
  });

  await assert.rejects(
    fixture.service.cancelSealedRebuildPreset({ projectId: 'project-a', pendingRunId }),
    (error) => error instanceof BuiltinBatchServiceError
      && error.code === 'SEALED_REBUILD_DECISION_INDETERMINATE'
  );
  const sealedTarget = join(
    fixture.projects.get('project-a'),
    '.ka', 'state', 'prompt-studio', 'pending-rebuild-presets',
    `${pendingRunId}.v1.json`
  );
  await assert.rejects(readFile(`${sealedTarget}.decision.v1.json`, 'utf8'), {
    code: 'ENOENT'
  });
});

test('separate service instances cannot commit opposite rebuild decisions', async (t) => {
  const fixture = await makeFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  await fixture.service.savePreset({
    projectId: 'project-a',
    configuration: { ...makeRequest(), generationLimit: 1 }
  });
  const pending = await fixture.service.savePreset({
    projectId: 'project-a',
    configuration: { ...makeRequest(), completionPolicy: 'rebuild', generationLimit: 13 },
    activation: 'pending'
  });
  const pendingRunId = `builtin-run-${'1'.repeat(32)}`;
  const sealed = await fixture.service.sealPendingRebuildPreset({
    projectId: 'project-a', pendingRunId, expectedConfirmedAt: pending.confirmedAt
  });
  const peer = fixture.createService();
  const outcomes = await Promise.allSettled([
    fixture.service.activateSealedRebuildPreset({
      projectId: 'project-a',
      pendingRunId,
      expectedBatchFingerprint: sealed.configBasis.batchFingerprint
    }),
    peer.cancelSealedRebuildPreset({ projectId: 'project-a', pendingRunId })
  ]);

  assert.equal(outcomes.filter((outcome) => outcome.status === 'fulfilled').length, 1);
  const rejected = outcomes.find((outcome) => outcome.status === 'rejected');
  assert.equal([
    'SEALED_REBUILD_CANCELLED', 'SEALED_REBUILD_ACTIVATION_COMMITTED'
  ].includes(rejected.reason?.code), true);
});

test('oversized rebuild decision receipts fail closed without being parsed', async (t) => {
  const fixture = await makeFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const pending = await fixture.service.savePreset({
    projectId: 'project-a',
    configuration: { ...makeRequest(), completionPolicy: 'rebuild', generationLimit: 14 },
    activation: 'pending'
  });
  const pendingRunId = `builtin-run-${'2'.repeat(32)}`;
  await fixture.service.sealPendingRebuildPreset({
    projectId: 'project-a', pendingRunId, expectedConfirmedAt: pending.confirmedAt
  });
  const decisionTarget = join(
    fixture.projects.get('project-a'),
    '.ka', 'state', 'prompt-studio', 'pending-rebuild-presets',
    `${pendingRunId}.v1.json.decision.v1.json`
  );
  await writeFile(decisionTarget, 'x'.repeat(4097), 'utf8');

  await assert.rejects(
    fixture.service.cancelSealedRebuildPreset({ projectId: 'project-a', pendingRunId }),
    (error) => error instanceof BuiltinBatchServiceError
      && error.code === 'SEALED_REBUILD_DECISION_INVALID'
  );
});

test('candidate discovery uses only the sealed rebuild preset and returns its exact fingerprint', async (t) => {
  let captured;
  const candidateFingerprint = 'e'.repeat(64);
  const fixture = await makeFixture({
    freezeCandidateSnapshot: async (input) => {
      captured = input;
      return {
        runId: input.pendingRunId,
        batchFingerprint: input.batchFingerprint,
        candidateFingerprint,
        candidates: [{ key: '角色:CHAR-001' }]
      };
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const pending = await fixture.service.savePreset({
    projectId: 'project-a',
    configuration: {
      ...makeRequest(), completionPolicy: 'rebuild', promptPresetId: 'frozen-candidates'
    },
    activation: 'pending'
  });
  const pendingRunId = `builtin-run-${'c'.repeat(32)}`;
  const sealed = await fixture.service.sealPendingRebuildPreset({
    projectId: 'project-a', pendingRunId, expectedConfirmedAt: pending.confirmedAt
  });
  const frozen = await fixture.service.freezeSealedRebuildCandidates({
    projectId: 'project-a',
    pendingRunId,
    expectedBatchFingerprint: sealed.configBasis.batchFingerprint
  });
  assert.deepEqual(frozen, { pendingRunId, candidateFingerprint, candidateCount: 1 });
  assert.equal(captured.preset.promptPresetId, 'frozen-candidates');
  assert.equal(captured.preset.confirmedAt, pending.confirmedAt);
  assert.equal(captured.batchFingerprint, sealed.configBasis.batchFingerprint);
  assert.equal(captured.createdAt, sealed.configBasis.createdAt);
  assert.equal(captured.softwareScriptsRoot, join(fixture.root, 'scripts'));
});

test('classification preparation freezes one run snapshot and derives an exact first lazy scope', async (t) => {
  let frozenInput = null;
  const candidates = Array.from({ length: 6 }, (_, index) => ({
    key: `角色:CHAR-${String(index + 1).padStart(3, '0')}`,
    assetFingerprint: String(index + 1).repeat(64),
    assetInputFingerprint: String(index + 2).repeat(64),
    hasValidCurrentImage: false,
    integrityState: 'clear'
  }));
  const candidateFingerprint = makeFrozenCandidateFingerprint(candidates);
  const fixture = await makeFixture({
    readCandidateSnapshot: async () => {
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    },
    freezeCandidateSnapshot: async (input) => {
      frozenInput = input;
      return {
        version: 1,
        runId: input.pendingRunId,
        batchConfirmedAt: input.preset.confirmedAt,
        batchFingerprint: input.batchFingerprint,
        completionPolicy: input.preset.completionPolicy,
        generationLimit: input.preset.generationLimit,
        enabledSheets: input.preset.enabledSheets,
        analysisConcurrency: input.preset.builtinConcurrency,
        createdAt: input.createdAt,
        candidateFingerprint,
        candidates
      };
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const preset = await fixture.service.savePreset({
    projectId: 'project-a',
    configuration: makeRequest()
  });
  const runId = `builtin-run-${'d'.repeat(32)}`;
  const prepared = await fixture.service.prepareClassificationScope({
    projectId: 'project-a',
    runId,
    expectedPresetConfirmedAt: preset.confirmedAt,
    runCreatedAt: '2026-08-04T01:03:00.000Z'
  });

  assert.equal(frozenInput.pendingRunId, runId);
  assert.equal(frozenInput.preset.confirmedAt, preset.confirmedAt);
  assert.equal(frozenInput.createdAt, '2026-08-04T01:03:00.000Z');
  assert.deepEqual(prepared.classificationScope.itemKeys, candidates.slice(0, 5).map(({ key }) => key));
  assert.equal(prepared.classificationScope.cursor, 6);
  assert.equal(prepared.classificationScope.hasMore, false);
  assert.deepEqual(prepared.candidateSnapshotReference, {
    version: 1,
    runId,
    batchConfirmedAt: preset.confirmedAt,
    batchFingerprint: frozenInput.batchFingerprint,
    candidateFingerprint,
    scopeStartCursor: 0
  });
  assert.equal(Object.isFrozen(prepared.classificationScope), true);
  assert.equal(Object.isFrozen(prepared.candidateSnapshotReference), true);
});

test('classification preparation never extends a settled finite batch with replacement candidates', async (t) => {
  let frozenInput = null;
  const candidates = Array.from({ length: 6 }, (_, index) => ({
    key: `角色:CHAR-${String(index + 1).padStart(3, '0')}`,
    assetFingerprint: String(index + 1).repeat(64),
    assetInputFingerprint: String(index + 2).repeat(64),
    hasValidCurrentImage: false,
    integrityState: 'clear'
  }));
  const candidateFingerprint = makeFrozenCandidateFingerprint(candidates);
  const fixture = await makeFixture({
    readCandidateSnapshot: async () => {
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    },
    freezeCandidateSnapshot: async (input) => {
      frozenInput = input;
      return {
        version: 1,
        runId: input.pendingRunId,
        batchConfirmedAt: input.preset.confirmedAt,
        batchFingerprint: input.batchFingerprint,
        completionPolicy: input.preset.completionPolicy,
        generationLimit: input.preset.generationLimit,
        enabledSheets: input.preset.enabledSheets,
        analysisConcurrency: input.preset.builtinConcurrency,
        createdAt: input.createdAt,
        candidateFingerprint,
        candidates
      };
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const preset = await fixture.service.savePreset({
    projectId: 'project-a',
    configuration: makeRequest()
  });
  const runId = `builtin-run-${'e'.repeat(32)}`;
  const runCreatedAt = '2026-08-04T01:03:00.000Z';
  const first = await fixture.service.prepareClassificationScope({
    projectId: 'project-a',
    runId,
    expectedPresetConfirmedAt: preset.confirmedAt,
    runCreatedAt
  });
  const screenplayRoot = join(fixture.projects.get('project-a'), 'cache', 'screenplay');
  await writeFile(join(screenplayRoot, '出图队列.json'), JSON.stringify({
    version: 5,
    builtinPromptBatch: { confirmedAt: preset.confirmedAt },
    candidateSnapshot: {
      runId,
      batchFingerprint: frozenInput.batchFingerprint,
      candidateFingerprint
    },
    activeScope: { ...first.classificationScope, version: 2 },
    classificationFailures: [],
    items: candidates.map((candidate) => ({
      key: candidate.key,
      inputFingerprint: 'f'.repeat(64),
      assetFingerprint: candidate.assetFingerprint,
      assetInputFingerprint: candidate.assetInputFingerprint
    }))
  }), 'utf8');
  const progressForSession = (session) => ({
    items: Object.fromEntries(first.classificationScope.itemKeys.map((key, index) => {
      const candidate = candidates[index];
      return [key, {
        status: index === 0 ? 'completed' : 'failed',
        ...(index === 0 ? {} : { terminal: true }),
        backend: 'builtin',
        builtinGenerationSession: session,
        inputFingerprint: 'f'.repeat(64),
        assetFingerprint: candidate.assetFingerprint,
        assetInputFingerprint: candidate.assetInputFingerprint
      }];
    }))
  });
  await writeFile(
    join(screenplayRoot, '出图进度.json'),
    JSON.stringify(progressForSession(preset.confirmedAt)),
    'utf8'
  );

  await assert.rejects(
    fixture.service.prepareClassificationScope({
      projectId: 'project-a',
      runId,
      expectedPresetConfirmedAt: preset.confirmedAt,
      runCreatedAt
    }),
    (error) => error instanceof BuiltinBatchServiceError
      && error.code === 'LAZY_SCOPE_STATE_INVALID'
  );
});

test('builtin batch configuration accepts a custom positive generation limit and rejects values above the queue bound', async (t) => {
  const fixture = await makeFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const custom = makeRequest();
  custom.generationLimit = 37;
  const saved = await fixture.service.savePreset({ projectId: 'project-a', configuration: custom });
  assert.equal(saved.generationLimit, 37);
  const excessive = makeRequest();
  excessive.generationLimit = 100_001;
  await assert.rejects(
    fixture.service.savePreset({ projectId: 'project-a', configuration: excessive }),
    (error) => error instanceof BuiltinBatchServiceError && error.code === 'INVALID_GENERATION_LIMIT'
  );
});

test('reclassification invalidates only cache entries from the selected categories', async (t) => {
  const fixture = await makeFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const request = makeRequest();
  request.enabledSheets = ['角色'];
  await fixture.service.savePreset({ projectId: 'project-a', configuration: request });
  const checkpoint = join(
    fixture.projects.get('project-a'), 'cache', 'screenplay', '.提示词分支分类.checkpoint.json'
  );
  const assignment = (key) => ({ key, selectedConditionModuleIds: [], placeholderValues: [] });
  await writeFile(checkpoint, JSON.stringify({
    version: 2,
    catalogFingerprint: 'a'.repeat(64),
    conditionRegistryFingerprint: 'b'.repeat(64),
    items: [
      { key: '角色:CHAR-001', classificationFingerprint: 'c'.repeat(64), assignment: assignment('角色:CHAR-001') },
      { key: '场景:SCENE-001', classificationFingerprint: 'd'.repeat(64), assignment: assignment('场景:SCENE-001') }
    ]
  }), 'utf8');

  const result = await fixture.service.invalidateClassificationCache({ projectId: 'project-a' });
  assert.deepEqual(result, { invalidatedCount: 1, enabledSheets: ['角色'] });
  const cached = JSON.parse(await readFile(checkpoint, 'utf8'));
  assert.deepEqual(cached.items.map(({ key }) => key), ['场景:SCENE-001']);
});

test('unchanged incremental batches commit a complete classification cache without an Agent task', async (t) => {
  let commits = 0;
  let rollbacks = 0;
  const fixture = await makeFixture({
    createClassificationSession: async () => ({
      pendingPages: [],
      pendingReferenceAnalyses: [],
      async commit() { commits += 1; return { processedCount: 7 }; },
      async rollback() { rollbacks += 1; }
    })
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  await fixture.service.savePreset({ projectId: 'project-a', configuration: makeRequest() });
  const checkpoint = join(
    fixture.projects.get('project-a'), 'cache', 'screenplay', '.提示词分支分类.checkpoint.json'
  );
  await writeFile(checkpoint, '{}', 'utf8');
  assert.equal(await fixture.service.hasClassificationCache({ projectId: 'project-a' }), true);

  assert.deepEqual(
    await fixture.service.tryReuseClassification({ projectId: 'project-a' }),
    { reused: true, pendingCount: 0, processedCount: 7 }
  );
  assert.equal(commits, 1);
  assert.equal(rollbacks, 0);
});

test('classification cache reuse retains the current run frozen scope', async (t) => {
  const runId = `builtin-run-${'f'.repeat(32)}`;
  const candidate = {
    key: '角色:CHAR-001',
    assetFingerprint: 'a'.repeat(64),
    assetInputFingerprint: 'b'.repeat(64),
    hasValidCurrentImage: false,
    integrityState: 'clear'
  };
  const candidateFingerprint = makeFrozenCandidateFingerprint([candidate]);
  let captured = null;
  const fixture = await makeFixture({
    readCandidateSnapshot: async () => {
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    },
    freezeCandidateSnapshot: async (input) => ({
      version: 1,
      runId: input.pendingRunId,
      batchConfirmedAt: input.preset.confirmedAt,
      batchFingerprint: input.batchFingerprint,
      completionPolicy: input.preset.completionPolicy,
      generationLimit: input.preset.generationLimit,
      enabledSheets: input.preset.enabledSheets,
      analysisConcurrency: input.preset.builtinConcurrency,
      createdAt: input.createdAt,
      candidateFingerprint,
      candidates: [candidate]
    }),
    createClassificationSession: async (_root, input) => {
      captured = input;
      return {
        pendingPages: [],
        pendingReferenceAnalyses: [],
        async commit() { return { processedCount: 1 }; },
        async rollback() { throw new Error('must not roll back'); }
      };
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const preset = await fixture.service.savePreset({ projectId: 'project-a', configuration: makeRequest() });
  const checkpoint = join(
    fixture.projects.get('project-a'), 'cache', 'screenplay', '.提示词分支分类.checkpoint.json'
  );
  await writeFile(checkpoint, '{}', 'utf8');

  assert.deepEqual(await fixture.service.tryReuseClassification({
    projectId: 'project-a',
    runId,
    expectedPresetConfirmedAt: preset.confirmedAt,
    runCreatedAt: '2026-08-04T01:03:00.000Z'
  }), { reused: true, pendingCount: 0, processedCount: 1 });
  assert.equal(captured.classificationScope.itemKeys[0], candidate.key);
  assert.equal(captured.candidateSnapshotReference.runId, runId);
});

test('a first batch without classification cache skips the synchronous reuse probe', async (t) => {
  let sessions = 0;
  const fixture = await makeFixture({
    createClassificationSession: async () => { sessions += 1; throw new Error('must not start'); }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  await fixture.service.savePreset({ projectId: 'project-a', configuration: makeRequest() });
  assert.equal(await fixture.service.hasClassificationCache({ projectId: 'project-a' }), false);

  assert.deepEqual(
    await fixture.service.tryReuseClassification({ projectId: 'project-a' }),
    { reused: false, pendingCount: null }
  );
  assert.equal(sessions, 0);
});

test('classification reuse rolls back and defers to the Agent when any item changed', async (t) => {
  let rollbacks = 0;
  const fixture = await makeFixture({
    createClassificationSession: async () => ({
      pendingPages: [{ page: 1 }],
      pendingReferenceAnalyses: [],
      async commit() { throw new Error('must not commit'); },
      async rollback() { rollbacks += 1; }
    })
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  await fixture.service.savePreset({ projectId: 'project-a', configuration: makeRequest() });
  const checkpoint = join(
    fixture.projects.get('project-a'), 'cache', 'screenplay', '.提示词分支分类.checkpoint.json'
  );
  await writeFile(checkpoint, '{}', 'utf8');

  assert.deepEqual(
    await fixture.service.tryReuseClassification({ projectId: 'project-a' }),
    { reused: false, pendingCount: 1 }
  );
  assert.equal(rollbacks, 1);
});

test('builtin batch configuration rejects cross-style references, weak visual unification and unknown fields', async (t) => {
  const fixture = await makeFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const expectCode = async (configuration, code) => assert.rejects(
    fixture.service.savePreset({ projectId: 'project-a', configuration }),
    (error) => {
      assert.equal(error instanceof BuiltinBatchServiceError, true);
      assert.equal(error.code, code);
      return true;
    }
  );
  const mismatch = makeRequest();
  mismatch.referenceIdsBySheet['角色'] = [fixture.references[0].referenceId];
  await expectCode(mismatch, 'REFERENCE_SELECTION_MISMATCH');

  const insufficient = makeRequest();
  insufficient.referenceModeBySheet['场景'] = 'visual-consistency';
  insufficient.referenceIdsBySheet['场景'] = [fixture.references[0].referenceId];
  await expectCode(insufficient, 'INSUFFICIENT_REFERENCE_IMAGES');

  const unknown = { ...makeRequest(), arbitraryCommand: 'rm -rf' };
  await expectCode(unknown, 'INVALID_BATCH_REQUEST');

  const duplicateCustomFields = makeRequest();
  duplicateCustomFields.promptOverridesBySheet['场景'] = {
    routeMode: 'default',
    promptText: 'Asset type: 场景\nCamera language: 广角',
    customFieldLabels: ['Camera language', 'camera language']
  };
  await expectCode(duplicateCustomFields, 'INVALID_PROMPT_OVERRIDE');
});

test('builtin batch configuration preserves validated custom prompt fields', async (t) => {
  const fixture = await makeFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const request = makeRequest();
  request.promptOverridesBySheet['场景'] = {
    routeMode: 'default',
    promptText: 'Asset type: 场景\nCamera language: 85mm telephoto',
    customFieldLabels: ['Camera language']
  };

  await fixture.service.savePreset({ projectId: 'project-a', configuration: request });
  const preset = JSON.parse(await readFile(join(fixture.projects.get('project-a'), 'cache', 'screenplay', '内置提示词预设.json'), 'utf8'));
  assert.deepEqual(preset.promptOverridesBySheet['场景'].customFieldLabels, ['Camera language']);
  assert.match(preset.promptOverridesBySheet['场景'].promptText, /Camera language: 85mm telephoto/u);
});

test('batch custom-field drafts persist per project and style with strict schema validation', async (t) => {
  const fixture = await makeFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const fields = (label) => Object.fromEntries(
    ['角色', '生物', '群演', '场景', '道具'].map((sheetName) => [sheetName, {
      inputImages: `${label}-${sheetName}-images`,
      primaryRequest: `${label}-${sheetName}-request`
    }])
  );

  const cgFields = fields('cg');
  const savedCg = await fixture.service.saveDraft({
    projectId: 'project-a',
    draft: { version: 1, styleId: 'cg', customFieldsBySheet: cgFields }
  });
  assert.deepEqual(savedCg.customFieldsBySheet, cgFields);
  assert.deepEqual((await fixture.service.readDraft({ projectId: 'project-a', styleId: 'cg' })).customFieldsBySheet, cgFields);
  assert.equal(await fixture.service.readDraft({ projectId: 'project-b', styleId: 'cg' }), null);

  const animeFields = fields('anime');
  await fixture.service.saveDraft({
    projectId: 'project-a',
    draft: { version: 1, styleId: 'anime', customFieldsBySheet: animeFields }
  });
  assert.deepEqual((await fixture.service.readDraft({ projectId: 'project-a', styleId: 'cg' })).customFieldsBySheet, cgFields);
  assert.deepEqual((await fixture.service.readDraft({ projectId: 'project-a', styleId: 'anime' })).customFieldsBySheet, animeFields);

  const persisted = JSON.parse(await readFile(
    join(fixture.projects.get('project-a'), '.ka', 'state', 'prompt-studio', 'prompt-studio-batch-drafts.v1.json'),
    'utf8'
  ));
  assert.deepEqual(Object.keys(persisted.styles).sort(), ['anime', 'cg']);

  await assert.rejects(
    fixture.service.saveDraft({
      projectId: 'project-a',
      draft: { version: 1, styleId: 'cg', customFieldsBySheet: { ...cgFields, extra: {} } }
    }),
    (error) => error instanceof BuiltinBatchServiceError && error.code === 'INVALID_BATCH_DRAFT'
  );
});

test('batch custom-field drafts read the legacy Cache location and migrate on the next save', async (t) => {
  const fixture = await makeFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const fields = Object.fromEntries(SHEETS.map((sheetName) => [sheetName, {
    inputImages: '',
    primaryRequest: `legacy-${sheetName}`
  }]));
  await writeFile(join(fixture.projects.get('project-a'), 'cache', 'prompt-studio-batch-drafts.v1.json'), `${JSON.stringify({
    version: 1,
    updatedAt: '2026-08-03T00:00:00.000Z',
    styles: { cg: fields }
  }, null, 2)}\n`, 'utf8');

  assert.deepEqual((await fixture.service.readDraft({ projectId: 'project-a', styleId: 'cg' })).customFieldsBySheet, fields);
  await fixture.service.saveDraft({
    projectId: 'project-a',
    draft: { version: 1, styleId: 'cg', customFieldsBySheet: fields }
  });
  assert.deepEqual(
    JSON.parse(await readFile(join(fixture.projects.get('project-a'), '.ka', 'state', 'prompt-studio', 'prompt-studio-batch-drafts.v1.json'), 'utf8')).styles.cg,
    fields
  );
});
