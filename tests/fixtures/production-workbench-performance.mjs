import { readProductionWorkbench } from '../../src/server/production-workbench-service.mjs';
import { createProductionWorkbenchOperations } from '../../src/server/production-workbench-operations.mjs';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { IdentitySealStore } from '../../src/server/screenplay-pipeline/identity-seal-store.mjs';
import { writeCurrentFormalAssets } from '../../src/server/screenplay-pipeline/current-formal-assets.mjs';
import { projectApprovedAssetIdentities } from '../../src/server/screenplay-pipeline/approved-formal-boundary.mjs';
import { emptyImportance } from '../../engine/scripts/lib/asset-importance.mjs';
import { createOrReadFrozenCandidateSnapshot } from '../../engine/scripts/lib/image_queue_candidate_snapshot.mjs';
import { createOrReadFrozenProductionInputs, frozenProductionRunIsActive } from '../../engine/scripts/lib/frozen-production-inputs.mjs';
import { screenplayStoragePaths } from '../../engine/scripts/lib/project-storage-layout.mjs';
import { resolveProjectScreenplayRoot } from '../../src/server/project-storage/layout.mjs';
import { createBuiltinGenerationSupervisorStore } from '../../src/server/builtin-generation/supervisor-store.mjs';
import { createBuiltinGenerationRun, updateBuiltinGenerationRun } from '../../src/server/builtin-generation/supervisor-state.mjs';
import { createExternalAssetRegistrationService } from '../../src/server/external-asset-registration-service.mjs';
import { ensureCurrentProjectLayoutV4 } from '../../src/server/project-storage/current-project-layout.mjs';
import { createWorkbenchFixture } from './production-workbench.mjs';

export const PERFORMANCE_ASSET_COUNTS = Object.freeze({
  characters: 107, creatures: 7, extras: 101, scenes: 144, props: 118
});

const categoryIdentity = Object.freeze({
  characters: ['CHAR', '角色'], creatures: ['CREATURE', '生物'], extras: ['CROWD', '群演'],
  scenes: ['SCENE', '场景'], props: ['PROP', '道具']
});
const categorySheet = Object.freeze({ characters: '角色', creatures: '生物', extras: '群演', scenes: '场景', props: '道具' });

const fixtureImportance = (index) => ({ ...emptyImportance(), level: index % 11 === 0 ? 'important' : 'general',
  status: 'assessed', reason: `确定性夹具依据 ${index + 1}`, assessmentId: `fixture-${index + 1}` });
const sha256 = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

const syntheticAsset = (category, categoryIndex, sourceOrder) => {
  const [prefix, label] = categoryIdentity[category];
  const serial = String(900_000 + categoryIndex).padStart(6, '0');
  const long = categoryIndex === 0 ? `长制作说明段落 ${label}。`.repeat(600) : `制作说明 ${label} ${serial}。`;
  return { assetId: `${prefix}-${serial}`, category, assetName: `性能夹具${label}${serial}`,
    scriptSetting: `第 ${(categoryIndex % 3) + 1} 集确定性${label}设定。`, productionNotes: long,
    appearanceCount: (categoryIndex % 3) + 1, sourceOrder, importance: fixtureImportance(sourceOrder - 1) };
};

export async function createPerformanceWorkbenchFixture(root, { persistNextDraft = true } = {}) {
  const fixture = await createWorkbenchFixture(root, { evidenceFanout: 200 });
  const review = await fixture.supervisor.startReview({ projectId: fixture.project.projectId });
  await fixture.supervisor.sealReview({ projectId: fixture.project.projectId, operationId: 'performance-seal',
    sourceRevision: review.draft.reference });
  const seal = await new IdentitySealStore(fixture.project.projectRoot).readCurrent();
  const sealed = await readProductionWorkbench(fixture.project);
  const seed = projectApprovedAssetIdentities(seal).map((asset) => ({ ...asset,
    productionNotes: sealed.assets.find(row => row.assetId === asset.assetId)?.productionNotes || `夹具制作说明：${asset.assetName}`,
    importance: sealed.assets.find(row => row.assetId === asset.assetId)?.importance ?? emptyImportance() }));
  const existing = Object.fromEntries(Object.keys(PERFORMANCE_ASSET_COUNTS).map(category =>
    [category, seed.filter(asset => asset.category === category).length]));
  const assets = [...seed];
  for (const [category, target] of Object.entries(PERFORMANCE_ASSET_COUNTS)) {
    for (let offset = existing[category]; offset < target; offset += 1) {
      assets.push(syntheticAsset(category, offset, assets.length + 1));
    }
  }
  const formal = await writeCurrentFormalAssets(fixture.project.projectRoot, { expectedSha256: null,
    operationId: 'performance-formal-477', assets });
  const frozenCandidates = formal.document.assets.map(asset => ({ key: asset.assetId,
    assetFingerprint: sha256([asset.assetId, asset.assetName]),
    assetInputFingerprint: sha256([asset.assetId, asset.productionNotes]),
    hasValidCurrentImage: false, integrityState: 'clear' }));
  const runId = `builtin-run-${'4'.repeat(32)}`;
  const confirmedAt = '2026-09-15T00:00:00.000Z';
  const batchFingerprint = sha256(['performance-batch', formal.sha256]);
  const builtinGenerationRoot = screenplayStoragePaths(await resolveProjectScreenplayRoot(fixture.project.projectRoot)).builtinGeneration;
  const candidateSnapshot = await createOrReadFrozenCandidateSnapshot({ builtinGenerationRoot, runId,
    batchConfirmedAt: confirmedAt, batchFingerprint, completionPolicy: 'incremental', generationLimit: 0,
    enabledSheets: ['角色', '生物', '群演', '场景', '道具'], analysisConcurrency: 3,
    createdAt: '2026-09-15T00:00:01.000Z', candidates: frozenCandidates });
  const frozenProduction = await createOrReadFrozenProductionInputs({ builtinGenerationRoot,
    request: { runId, batchConfirmedAt: confirmedAt, batchFingerprint },
    source: { kind: 'formal', sha256: formal.sha256, eligibilityFingerprint: `formal:${formal.sha256}`, recordsBySheet: [] },
    items: frozenCandidates, candidates: frozenCandidates });
  const fail = (code, message, options) => { throw Object.assign(new Error(message, options), { code }); };
  const runStore = createBuiltinGenerationSupervisorStore({ resolveProjectRoot: async () => fixture.project.projectRoot, fail });
  const createdRun = createBuiltinGenerationRun({ runId, mode: 'reuse-or-build', presetConfirmedAt: confirmedAt,
    now: '2026-09-15T00:00:02.000Z' });
  await runStore.writeRun(fixture.project.projectId,
    updateBuiltinGenerationRun(createdRun, { phase: 'queue-ready' }, '2026-09-15T00:00:03.000Z'));
  const frozenBatch = { candidateSnapshot, frozenProduction,
    active: await frozenProductionRunIsActive({ skillRoot: fixture.project.projectRoot, snapshot: frozenProduction }) };
  let workbench = await readProductionWorkbench(fixture.project);
  if (persistNextDraft) {
    const editable = workbench.assets.find(asset => !asset.isReuse);
    const operations = createProductionWorkbenchOperations({ workspace: fixture.workspace,
      supervisor: fixture.supervisor, delivery: {} });
    await operations.saveAsset({ projectId: fixture.project.projectId,
      operationId: 'performance-next-draft', expectedRevision: workbench.production.revision,
      assetKey: editable.key, text: `${editable.productionNotes}\n锁定后的下一版草稿。` });
    // The fixture represents a project reopened with a valid persistent page
    // cache. Full cache construction is measured independently.
    workbench = await readProductionWorkbench(fixture.project);
  }
  return { ...fixture, formal, frozenBatch, workbench };
}

export async function convertPerformanceFixtureToExternal(fixture) {
  const assets = Object.fromEntries(Object.values(categorySheet).map(sheet => [sheet, []]));
  for (const asset of fixture.formal.document.assets) assets[categorySheet[asset.category]].push({
    assetId: asset.assetId, assetName: asset.assetName, productionNotes: asset.productionNotes,
    scriptSetting: asset.scriptSetting, appearanceCount: asset.appearanceCount, importance: asset.importance,
    rowNumber: asset.sourceOrder + 1
  });
  const registration = { version: 1, source: 'external-workbook', filename: '477项外部资产表.xlsx',
    sha256: '7'.repeat(64), registeredAt: '2026-09-15T00:00:04.000Z', assetCount: 477, assets };
  const externalProject = { ...fixture.project, projectRoot: join(fixture.root, 'external-477-project') };
  await mkdir(externalProject.projectRoot, { recursive: true });
  await ensureCurrentProjectLayoutV4(externalProject.projectRoot);
  const service = createExternalAssetRegistrationService({ resolveProjectRoot: async () => externalProject.projectRoot,
    materializeProjectRuntime: async () => {}, parseWorkbook: async () => registration });
  await service.registerWorkbook({ projectId: fixture.project.projectId, filename: registration.filename,
    stream: Readable.from([Buffer.from('performance fixture')]) });
  return readProductionWorkbench(externalProject);
}
