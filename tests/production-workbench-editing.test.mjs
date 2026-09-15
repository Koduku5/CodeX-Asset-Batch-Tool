import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkbenchFixture } from './fixtures/production-workbench.mjs';
import { createProductionWorkbenchOperations } from '../src/server/production-workbench-operations.mjs';
import { readProductionWorkbench } from '../src/server/production-workbench-service.mjs';
import { readProductionContent, productionBasisRoot, writeProductionContent } from '../src/server/production-workbench-storage.mjs';
import { createScreenplayPipelineDeliveryService } from '../src/server/screenplay-pipeline-delivery-service.mjs';
import { IdentitySealStore } from '../src/server/screenplay-pipeline/identity-seal-store.mjs';
import { ProductionNoteDraftStore } from '../src/server/screenplay-pipeline/production-note-draft-store.mjs';
import { readCurrentFormalAssets } from '../src/server/screenplay-pipeline/current-formal-assets.mjs';
import { createExternalAssetRegistrationService } from '../src/server/external-asset-registration-service.mjs';
import { Readable } from 'node:stream';

async function setup(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'ka-production-editing-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const f = await createWorkbenchFixture(root, options);
  const noteCalls = [];
  const delivery = createScreenplayPipelineDeliveryService({ workspace: f.workspace, supervisor: f.supervisor,
    withWorkbookRepairAdmission: async (_projectId, operation) => operation(), readPrompt: async () => 'fixture',
    runProductionNoteTurn: async (invocation) => {
      noteCalls.push(invocation.input);
      if (options.reject?.(invocation.input)) throw new Error('该项服务暂时失败');
      await invocation.recordInvocationIdentity({ threadId: `note-${noteCalls.length}`, turnId: `turn-${noteCalls.length}` });
      return { toolCalls: [], output: { productionNotes: `${invocation.input.assetName}：已生成的完整制作说明。` } };
    } });
  const makeOperations = () => createProductionWorkbenchOperations({ workspace: f.workspace, supervisor: f.supervisor, delivery });
  const operations = makeOperations();
  const read = () => readProductionWorkbench(f.project);
  const generate = async (operationId) => {
    const before = await read();
    const result = await operations.generate({ projectId: f.project.projectId, operationId,
      expectedRevision: before.production.revision });
    await operations.wait(f.project.projectId);
    return { result, data: await read() };
  };
  return { ...f, operations, makeOperations, noteCalls, read, generate };
}

test('explicit generation leaves review editable, skips reuse, persists manual content and supports merge/split without early publishing', async (t) => {
  const f = await setup(t), projectId = f.project.projectId;
  const review = await f.supervisor.startReview({ projectId });
  assert.equal(review.unresolvedCases.length, 0);
  assert.equal(f.calls.world, 0);
  let data = await f.read();
  assert.equal(data.production.phase, 'review');
  assert.equal(data.production.canGenerate, true);
  const generated = await f.generate('explicit-generation');
  assert.equal(generated.result.production.phase, 'generating');
  data = generated.data;
  assert.equal(data.production.phase, 'editing');
  assert.equal(data.production.error, null);
  assert.equal(data.production.progress.completed, 7);
  assert.equal(data.review.canEdit, true);
  assert.equal(f.calls.world, 1);
  assert.equal(f.noteCalls.length, 5);
  for (const call of f.noteCalls) {
    const asset = data.assets.find((item) => item.key === call.assetId);
    assert.equal(call.scriptSetting, asset.visualDescription,
      'generation must use the same visual setting shown in the workbench, not accumulated narrative facts');
  }
  assert.ok(f.noteCalls.every((call) => !call.assetName.includes('老王')));
  assert.equal(await new IdentitySealStore(f.project.projectRoot).readCurrent(), null);
  assert.equal(await readCurrentFormalAssets(f.project.projectRoot), null);

  const state = await readProductionContent(f.project.projectRoot);
  const dispatchStore = new ProductionNoteDraftStore(productionBasisRoot(f.project.projectRoot, state.job.basisId));
  const originalDispatch = await dispatchStore.readCurrent();
  const black = data.assets.find((asset) => asset.assetName.includes('黑色校服'));
  const white = data.assets.find((asset) => asset.assetName.includes('白色礼服'));
  const reuse = data.assets.find((asset) => asset.isReuse);
  const staleRevision = data.production.revision;
  data = await f.operations.saveAsset({ projectId, operationId: 'manual-note', expectedRevision: staleRevision,
    assetKey: black.key, text: '人工核对：校服袖口保留完整银线。' });
  await assert.rejects(f.operations.saveAsset({ projectId, operationId: 'stale-note', expectedRevision: staleRevision,
    assetKey: black.key, text: '过时页面不能覆盖' }), { code: 'PRODUCTION_CONTENT_CONFLICT' });
  await assert.rejects(f.operations.saveAsset({ projectId, operationId: 'change-reuse', expectedRevision: data.production.revision,
    assetKey: reuse.key, text: '不可改写来源' }), { code: 'PRODUCTION_ASSET_READONLY' });
  data = await f.operations.saveWorld({ projectId, operationId: 'manual-world', expectedRevision: data.production.revision,
    genre: '悬疑', text: '人工补充世界观，现有说明不自动联动。' });
  assert.equal(f.calls.world, 1);
  assert.equal(f.noteCalls.length, 5);
  assert.deepEqual(await dispatchStore.readCurrent(), originalDispatch, 'manual changes do not rewrite frozen agent results');
  assert.equal((await f.read()).worldOverview.text, '人工补充世界观，现有说明不自动联动。');
  assert.equal((await f.makeOperations().saveWorld({ projectId, operationId: 'manual-world', expectedRevision: staleRevision,
    genre: '悬疑', text: '重复ID但不同原请求' }).catch((e) => e)).code, 'PRODUCTION_OPERATION_CONFLICT');

  await f.supervisor.applyReviewCommand({ projectId, operationId: 'keep-existing-design', sourceRevision: data.review.sourceRevision,
    command: { type: 'merge_duplicate', draftAssetIds: [black.key, white.key], keepDraftAssetId: black.key } });
  data = await f.read();
  assert.equal(data.assets.length, 5);
  assert.equal(data.assets.find((asset) => asset.key === black.key).productionNotes, '人工核对：校服袖口保留完整银线。');
  assert.equal(data.production.assetsByKey[black.key].state, 'ready');
  assert.equal(f.noteCalls.length, 5, 'choosing an existing duplicate never calls a redesign agent');
  await f.supervisor.undoReview({ projectId, operationId: 'undo-merge', sourceRevision: data.review.sourceRevision });
  data = await f.read();
  assert.match(data.assets.find((asset) => asset.key === white.key).productionNotes, /白色礼服/);
  const currentBlack = data.assets.find((asset) => asset.key === black.key);
  await f.supervisor.applyReviewCommand({ projectId, operationId: 'split-style', sourceRevision: data.review.sourceRevision,
    command: { type: 'split', draftAssetId: black.key, assets: currentBlack.candidateIds.map((id, i) => ({
      category: 'characters', assetName: `校服造型${i + 1}`, candidateIds: [id] })) } });
  data = await f.read();
  assert.equal(Object.values(data.production.assetsByKey).filter((asset) => asset.state === 'missing').length, 2);
  const filled = await f.generate('fill-new-styles');
  assert.equal(filled.data.production.progress.completed, filled.data.production.progress.total);
  assert.equal(f.calls.world, 1, 'saved world is reused for newly added styles');
  assert.equal(f.noteCalls.length, 7);
  assert.equal(await readCurrentFormalAssets(f.project.projectRoot), null);
});

test('unresolved identities block generation; partial failure reopens and retries only missing notes', async (t) => {
  let rejectWhite = true;
  const f = await setup(t, { ambiguous: true, reject: (input) => rejectWhite && input.assetName.includes('白色礼服') });
  const projectId = f.project.projectId;
  await f.supervisor.startReview({ projectId });
  let data = await f.read();
  await assert.rejects(f.operations.generate({ projectId, operationId: 'too-early', expectedRevision: data.production.revision }),
    { code: 'PRODUCTION_GENERATION_BLOCKED' });
  const pending = data.assets.find((asset) => data.review.cases.some(reviewCase =>
    reviewCase.sides.some(side => side.draftAssetId === asset.key)));
  await f.supervisor.applyReviewCommand({ projectId, operationId: 'independent', sourceRevision: data.review.sourceRevision,
    command: { type: 'keep_independent', draftAssetIds: [pending.key] } });
  data = (await f.generate('partial-generation')).data;
  assert.equal(data.production.phase, 'editing');
  assert.equal(data.production.canRetry, true);
  assert.equal(data.production.progress.failed, 1);
  const completedNames = f.noteCalls.filter((call) => !call.assetName.includes('白色礼服')).map((call) => call.assetName);
  const interrupted = await readProductionContent(f.project.projectRoot);
  interrupted.job.status = 'running'; interrupted.job.ownerPid = 2147483000;
  await writeProductionContent(f.project.projectRoot, interrupted);
  data = await f.read();
  assert.equal(data.production.phase, 'editing');
  assert.match(data.production.error, /中断/);
  assert.equal(data.production.canRetry, true);
  assert.equal(data.review.canEdit, false);
  assert.equal(data.production.world.canEdit, false);
  const existing = data.assets.find((asset) => !asset.isReuse);
  await assert.rejects(f.supervisor.applyReviewCommand({ projectId, operationId: 'modify-interrupted-input',
    sourceRevision: data.review.sourceRevision, command: { type: 'rename', draftAssetId: existing.key, assetName: '禁止绕过旧任务' } }),
  { code: 'PRODUCTION_CONTENT_BUSY' });
  await assert.rejects(f.operations.saveAsset({ projectId, operationId: 'mask-interrupted-result',
    expectedRevision: data.production.revision, assetKey: existing.key, text: '禁止绕过原任务核对' }),
  { code: 'PRODUCTION_ASSET_READONLY' });
  rejectWhite = false;
  data = (await f.generate('retry-missing')).data;
  assert.equal(data.production.error, null, JSON.stringify((await readProductionContent(f.project.projectRoot)).job));
  assert.equal(data.production.progress.completed, data.production.progress.total);
  assert.equal(f.calls.world, 1);
  assert.equal((await readProductionContent(f.project.projectRoot)).job.basisId, interrupted.job.basisId);
  for (const name of completedNames) assert.equal(f.noteCalls.filter(call => call.assetName === name).length, 1,
    'completed notes must not be regenerated; previously queued notes may now run');
  assert.equal(await new IdentitySealStore(f.project.projectRoot).readCurrent(), null);
});

test('imported manual workbook supersedes abandoned generation and edits remain a draft until final lock', async (t) => {
  const f = await setup(t), projectId = f.project.projectId;
  await f.supervisor.startReview({ projectId });
  await f.generate('old-analysis-generation');
  let registration = { version: 1, source: 'external-workbook', filename: '人工核对.xlsx', sha256: 'a'.repeat(64),
    registeredAt: '2026-09-08T00:00:00.000Z', assetCount: 1,
    assets: { 角色: [{ assetId: 'CHAR-001-EP1-S01', assetName: '人工命名', productionNotes: '人工表的权威说明', rowNumber: 2 }],
      生物: [], 群演: [], 场景: [], 道具: [] } };
  const imports = createExternalAssetRegistrationService({ resolveProjectRoot: async () => f.project.projectRoot,
    materializeProjectRuntime: async () => {}, parseWorkbook: async () => registration });
  await imports.registerWorkbook({ projectId, filename: registration.filename, stream: Readable.from([Buffer.from('fixture')]) });
  const formal = await readCurrentFormalAssets(f.project.projectRoot);
  let data = await f.read();
  assert.equal(data.sourceKind, 'external');
  assert.equal(data.production.phase, 'editing');
  assert.equal(data.production.world.text, '');
  assert.equal(data.assets[0].productionNotes, '人工表的权威说明');
  assert.equal(data.production.canGenerate, false);
  const calls = [f.calls.world, f.noteCalls.length];
  data = await f.operations.saveAsset({ projectId, operationId: 'edit-imported-content', expectedRevision: data.production.revision,
    assetKey: data.assets[0].key, text: '工作台继续修改，等锁定后才替换正式资料。' });
  assert.equal(data.assets[0].productionNotes, '工作台继续修改，等锁定后才替换正式资料。');
  assert.deepEqual(await readCurrentFormalAssets(f.project.projectRoot), formal);
  assert.deepEqual([f.calls.world, f.noteCalls.length], calls);
  registration = { ...registration, sha256: 'b'.repeat(64), assets: { ...registration.assets,
    角色: [{ ...registration.assets.角色[0], productionNotes: '后来重新导入的人工修订优先' }] } };
  await imports.registerWorkbook({ projectId, filename: registration.filename, stream: Readable.from([Buffer.from('new fixture')]) });
  data = await f.read();
  assert.equal(data.assets[0].productionNotes, '后来重新导入的人工修订优先');
});

test('a saved manual world never bypasses an unsettled original world turn', async (t) => {
  let worldCalls = 0, reconciliations = 0, settled = false;
  const f = await setup(t, { worldPorts: {
    runWorldTurn: async (invocation) => {
      worldCalls++;
      const identity = { threadId: 'original-world-thread', turnId: 'original-world-turn', threadMode: 'new_thread' };
      await invocation.recordInvocationIdentity(identity);
      return { status: 'unknown', ...identity };
    },
    reconcileWorldTurn: async (request) => {
      reconciliations++;
      assert.equal(request.threadId, 'original-world-thread');
      assert.equal(request.turnId, 'original-world-turn');
      return settled ? { status: 'completed', threadId: request.threadId, turnId: request.turnId,
        toolCalls: [], output: { genre: '悬疑', content: '原来世界观任务的结果' } }
        : { status: 'unknown', threadId: request.threadId, turnId: request.turnId };
    }
  } });
  await f.supervisor.startReview({ projectId: f.project.projectId });
  await f.generate('original-world');
  const saved = await readProductionContent(f.project.projectRoot);
  // Reproduce a legacy revision that allowed a manual save while a world turn
  // was unknown. Recovery must settle that turn before proceeding to notes.
  saved.world = { genre: '人工题材', text: '人工世界观正文仍然优先。' };
  await writeProductionContent(f.project.projectRoot, saved);
  let data = (await f.generate('reconcile-still-unknown')).data;
  assert.equal(reconciliations, 1);
  assert.equal(f.noteCalls.length, 0);
  assert.equal(data.production.canRetry, true);
  settled = true;
  data = (await f.generate('reconcile-completed')).data;
  assert.equal(reconciliations, 2);
  assert.equal(worldCalls, 1);
  assert.equal(f.noteCalls.length, 5);
  assert.ok(f.noteCalls.every((call) => call.content === '人工世界观正文仍然优先。'));
  assert.equal(data.worldOverview.text, '人工世界观正文仍然优先。');
  assert.equal(data.production.error, null);
});
