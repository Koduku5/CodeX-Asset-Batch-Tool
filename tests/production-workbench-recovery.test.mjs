import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkbenchFixture } from './fixtures/production-workbench.mjs';
import { createProductionWorkbenchOperations } from '../src/server/production-workbench-operations.mjs';
import { readProductionWorkbench } from '../src/server/production-workbench-service.mjs';
import { readProductionContent, writeProductionContent, productionBasisRoot }
  from '../src/server/production-workbench-storage.mjs';
import { createScreenplayPipelineDeliveryService } from '../src/server/screenplay-pipeline-delivery-service.mjs';
import { ProductionNoteDraftStore } from '../src/server/screenplay-pipeline/production-note-draft-store.mjs';
import { WorldOverviewStore } from '../src/server/screenplay-pipeline/world-overview-store.mjs';

async function setup(t, { unknownWhite = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'ka-workbench-recovery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fixture = await createWorkbenchFixture(root);
  const projectId = fixture.project.projectId;
  await fixture.supervisor.startReview({ projectId });
  const calls = [];
  const reconciliations = [];
  const reconciliationState = { terminal: false };
  const delivery = createScreenplayPipelineDeliveryService({
    workspace: fixture.workspace, supervisor: fixture.supervisor,
    withWorkbookRepairAdmission: async (_projectId, operation) => operation(),
    readPrompt: async () => 'fixture',
    reconcileProductionNoteTurn: async (identity) => {
      reconciliations.push(identity);
      return reconciliationState.terminal
        ? { ...identity, status: 'terminal_reconciled', turnStatus: 'failed' }
        : { ...identity, status: 'outcome_unknown' };
    },
    runProductionNoteTurn: async (invocation) => {
      calls.push(invocation.input);
      const identity = { threadId: `note-${calls.length}`, turnId: `turn-${calls.length}` };
      await invocation.recordInvocationIdentity(identity);
      if (unknownWhite && invocation.input.assetName.includes('白色')) {
        throw Object.assign(new Error('Exact note turn has not been reconciled'), { outcomeUnknown: true, ...identity });
      }
      return { toolCalls: [], output: { productionNotes: `${invocation.input.assetName}完整制作说明。` } };
    }
  });
  const operations = createProductionWorkbenchOperations({
    workspace: fixture.workspace, supervisor: fixture.supervisor, delivery
  });
  const read = () => readProductionWorkbench(fixture.project);
  const generate = async (operationId) => {
    const before = await read();
    await operations.generate({ projectId, operationId, expectedRevision: before.production.revision });
    await operations.wait(projectId);
    return read();
  };
  return { ...fixture, projectId, operations, read, generate, noteCalls: calls, reconciliations, reconciliationState };
}

test('unknown note dispatch cannot be hidden by manual content and remains retryable even when text exists', async (t) => {
  const f = await setup(t, { unknownWhite: true });
  let data = await f.generate('unknown-note');
  const white = data.assets.find((asset) => asset.assetName.includes('白色'));
  assert.equal(data.production.canRetry, true);
  assert.equal(data.review.canEdit, false);
  assert.equal(data.production.assetsByKey[white.key].canEdit, false);
  assert.equal(data.production.world.canEdit, false);
  await assert.rejects(f.operations.saveAsset({ projectId: f.projectId, operationId: 'fill-unknown',
    expectedRevision: data.production.revision, assetKey: white.key, text: '手动填入不能核销远端任务。' }),
  { code: 'PRODUCTION_ASSET_READONLY' });
  await assert.rejects(f.operations.saveWorld({ projectId: f.projectId, operationId: 'edit-unknown-world',
    expectedRevision: data.production.revision, genre: '剧情', text: '等待核销时不可改变生成输入。' }),
  { code: 'PRODUCTION_WORLD_READONLY' });

  // Reproduce an already-saved overlay from the old implementation. Existing
  // text must not strand its still-unreconciled exact dispatch after upgrade.
  const state = await readProductionContent(f.project.projectRoot);
  assert.equal(state.job.outcomeUnknown, true);
  state.notes[white.key] = { category: white.category, candidateIds: white.candidateIds,
    text: '旧版曾允许在未知任务存在时保存的正文。', manual: true };
  await writeProductionContent(f.project.projectRoot, state);
  data = await f.read();
  assert.equal(data.production.assetsByKey[white.key].state, 'ready');
  assert.equal(data.production.canRetry, true);
  assert.equal(data.production.canGenerate, true);
  assert.equal(data.review.canEdit, false);
  await f.generate('reconcile-existing-manual-overlay');
  assert.equal(f.reconciliations.length, 1, 'saved text must not prevent exact dispatch reconciliation');
  assert.equal(f.noteCalls.filter((asset) => asset.assetName.includes('白色')).length, 1);
  assert.equal((await f.read()).assets.find((asset) => asset.key === white.key).productionNotes,
    '旧版曾允许在未知任务存在时保存的正文。');
  f.reconciliationState.terminal = true;
  await f.generate('finish-reconciled-manual-overlay');
  assert.equal(f.reconciliations.length, 2);
  assert.equal(f.noteCalls.filter((asset) => asset.assetName.includes('白色')).length, 1,
    'proved terminal plus saved text must not dispatch an unnecessary replacement turn');
  const completed = await readProductionContent(f.project.projectRoot);
  assert.equal(completed.job.status, 'completed');
  assert.equal(completed.job.outcomeUnknown, false);
  const draft = await new ProductionNoteDraftStore(productionBasisRoot(f.project.projectRoot,
    completed.job.basisId)).readCurrent();
  const entry = draft.document.entries.find((item) => item.assetId === white.key);
  assert.equal(entry.uncertainDispatch, undefined);
  assert.equal(entry.productionNotes, '旧版曾允许在未知任务存在时保存的正文。');
  assert.equal((await f.read()).assets.find((asset) => asset.key === white.key).productionNotes,
    entry.productionNotes);
});

test('interrupted owner cannot change review and retry preserves the generation and exact pending turn', async (t) => {
  const f = await setup(t, { unknownWhite: true });
  let data = await f.generate('before-process-loss');
  const white = data.assets.find((asset) => asset.assetName.includes('白色'));
  const state = await readProductionContent(f.project.projectRoot);
  const oldBasis = state.job.basisId;
  const oldWorldOperation = state.job.worldOperationId;
  const draft = await new ProductionNoteDraftStore(productionBasisRoot(f.project.projectRoot, oldBasis)).readCurrent();
  const pending = draft.document.entries.find((entry) => entry.assetId === white.key).uncertainDispatch;
  assert.ok(pending.threadId);
  assert.ok(pending.turnId);
  // This is the persisted window after dispatch but before job settlement: the
  // child store knows the exact invocation, while the parent still says running.
  state.job.status = 'running';
  state.job.ownerPid = 99_999_999;
  state.job.outcomeUnknown = false;
  await writeProductionContent(f.project.projectRoot, state);
  data = await f.read();
  assert.equal(data.review.canEdit, false);
  assert.equal(data.production.canRetry, true);
  await assert.rejects(f.supervisor.applyReviewCommand({ projectId: f.projectId,
    operationId: 'rename-before-reconciliation', sourceRevision: data.review.sourceRevision,
    command: { type: 'rename', draftAssetId: white.key, assetName: '白色礼服修正名' } }),
  { code: 'PRODUCTION_CONTENT_BUSY' });
  await f.generate('retry-after-process-loss');
  const retried = await readProductionContent(f.project.projectRoot);
  assert.equal(retried.job.basisId, oldBasis);
  assert.equal(retried.job.worldOperationId, oldWorldOperation);
  assert.equal(f.calls.world, 1);
  assert.equal(f.noteCalls.filter((asset) => asset.assetName.includes('白色')).length, 1);
  assert.deepEqual(f.reconciliations, [{ threadId: pending.threadId, turnId: pending.turnId }]);
});

test('a final response projection read error does not prevent a committed generation from starting or duplicate it on replay', async (t) => {
  const f = await setup(t);
  const data = await f.read();
  const expectedNoteCalls = data.assets.filter(asset => !asset.isReuse && !asset.productionNotes.trim()).length;
  const request = { projectId: f.projectId, operationId: 'response-read-fault',
    expectedRevision: data.production.revision };
  const original = WorldOverviewStore.prototype.readCurrent;
  let injected = false;
  try {
    WorldOverviewStore.prototype.readCurrent = async function (...args) {
      // Fault only the response DTO's read after job commit, not the source
      // projection or the background runner's independently recoverable reads.
      if (!injected && this.currentPath.includes('generations')
        && new Error().stack.includes('readProductionContentView')) {
        injected = true;
        throw Object.assign(new Error('Transient response projection read error'), { code: 'EIO' });
      }
      return original.apply(this, args);
    };
    await assert.rejects(f.operations.generate(request), { code: 'EIO' });
  } finally {
    WorldOverviewStore.prototype.readCurrent = original;
  }
  assert.equal(injected, true);
  await f.operations.wait(f.projectId);
  const after = await f.read();
  assert.equal((await readProductionContent(f.project.projectRoot)).job.status, 'completed');
  assert.equal(after.production.phase, 'editing');
  assert.equal(f.calls.world, 1);
  assert.equal(f.noteCalls.length, expectedNoteCalls);
  const replay = await f.operations.generate(request);
  await f.operations.wait(f.projectId);
  assert.equal(replay.production.phase, 'editing');
  assert.equal(f.calls.world, 1);
  assert.equal(f.noteCalls.length, expectedNoteCalls);
});
