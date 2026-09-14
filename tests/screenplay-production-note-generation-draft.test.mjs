import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createScreenplayPipelineDeliveryService } from '../src/server/screenplay-pipeline-delivery-service.mjs';
import { ProductionNoteDraftStore } from '../src/server/screenplay-pipeline/production-note-draft-store.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'note-generation-draft-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const protectedPath = join(root, 'existing-external-formal.json');
  await writeFile(protectedPath, 'externally imported formal assets stay unchanged');
  const approved = { sealId: 'generation-basis-1', sealHash: 'a'.repeat(64), assets: [
    { assetId: 'draft-existing', assetName: '小明（校服）', category: 'characters', scriptSetting: '历史校服', appearanceCount: 2, sourceOrder: 1 },
    { assetId: 'draft-new', assetName: '小明（礼服）', category: 'characters', scriptSetting: '白色礼服', appearanceCount: 1, sourceOrder: 2 },
  ] };
  const world = { sourceSeal: { sealId: approved.sealId, sealHash: approved.sealHash }, genre: '都市', content: '当代校园。' };
  const admissions = [];
  const forbidden = async () => { assert.fail('draft generation must never read/write formal assets, seal, world or Excel'); };
  const controls = { authorizeNewWork: async () => {}, authorizeCompletion: async () => {}, commit: async (op) => op(),
    recordInvocationIdentity: async (identity) => { admissions.push(identity); } };
  const supervisor = { generateWorldOverview: forbidden, getStatus: forbidden, reconcileExcelCompletion: forbidden,
    reconcileExcelRepair: forbidden, repairExcelCompletion: forbidden,
    runAdmittedWork: async (identity, operation) => { admissions.push(identity); return operation(controls); } };
  const service = (runProductionNoteTurn, reconcileProductionNoteTurn = async () => ({ status: 'outcome_unknown' })) =>
    createScreenplayPipelineDeliveryService({ supervisor, workspace: { sharedAssetsRoot: root, getProject: forbidden },
      readApprovedAssetQueue: forbidden, readWorldOverview: forbidden, readCurrentFormalAssets: forbidden,
      writeCurrentFormalAssets: forbidden, withdrawIncompleteCurrentFormalAssets: forbidden,
      createProductionNoteDraftStore: forbidden, buildCurrentFormalWorkbook: forbidden,
      reconcileCurrentFormalWorkbookCompletion: forbidden, readPrompt: async () => '现有制作说明提示词',
      runProductionNoteTurn, reconcileProductionNoteTurn });
  return { root, approved, world, service, admissions, request: (extra = {}) => ({ projectId: 'p', operationId: 'generate',
    approved, world, draftStore: new ProductionNoteDraftStore(root), ...extra }),
  unchanged: async () => assert.equal(await readFile(protectedPath, 'utf8'), 'externally imported formal assets stay unchanged') };
}

test('editable generation injects reused notes, persists new notes, and reopens without publishing or redispatch', async (t) => {
  const f = await fixture(t);
  f.approved.assets[1].identityFacts = [{ statement: '学生会长', qualification: '本届', evidence: [{ text: '原文身份依据' }] }];
  f.approved.assets[1].relationships = [{ targetName: '母亲', targetEntityId: null, relation: '女儿', qualification: '', evidence: [{ text: '原文关系依据' }] }];
  let calls = 0;
  const service = f.service(async (invocation) => {
    calls++;
    assert.equal(invocation.input.assetId, 'draft-new');
    assert.equal(invocation.input.content, '当代校园。');
    assert.equal(Object.hasOwn(invocation.input, 'identityFacts'), false);
    assert.equal(Object.hasOwn(invocation.input, 'relationships'), false);
    assert.equal(invocation.input.scriptSetting, '白色礼服');
    await invocation.recordInvocationIdentity({ threadId: 'thread-new', turnId: 'turn-new' });
    return { output: { productionNotes: '白色礼服的完整制作说明' }, toolCalls: [] };
  });
  const result = await service.generateProductionNoteDraft(f.request({ initialNotesByAssetId: { 'draft-existing': '来源季不可修改的校服制作说明' } }));
  assert.equal(result.completed, true);
  assert.deepEqual(result.assets.map((a) => a.productionNotes), ['来源季不可修改的校服制作说明', '白色礼服的完整制作说明']);
  assert.equal(calls, 1);
  const reopened = await f.service(async () => assert.fail('completed notes must not regenerate')).generateProductionNoteDraft(f.request({
    operationId: 'reopen', world: { ...f.world, content: '人工修改世界观，不联动说明。' }
  }));
  assert.deepEqual(reopened.assets, result.assets);
  const entries = (await new ProductionNoteDraftStore(f.root).readCurrent()).document.entries;
  assert.ok(entries.every((entry) => entry.completed && !entry.uncertainDispatch));
  await f.unchanged();
});

test('editable generation preserves success after first plus five failures and only explicit continue grants five more', async (t) => {
  const f = await fixture(t), calls = [];
  await assert.rejects(f.service(async (invocation) => {
    calls.push(invocation.input.assetId);
    if (invocation.input.assetId === 'draft-new') {
      while (!(await new ProductionNoteDraftStore(f.root).readCurrent()).document.entries.find(entry => entry.assetId === 'draft-existing').completed) {
        await new Promise(resolve => setTimeout(resolve, 1));
      }
      const threadId = `rejected-thread-${calls.length}`;
      await invocation.recordThreadIdentity({ threadId });
      throw Object.assign(new Error('definite request rejection'), { threadId, outcomeUnknown: false });
    }
    return { output: { productionNotes: '已完成说明' }, toolCalls: [] };
  }).generateProductionNoteDraft(f.request()), (error) => error.code === 'PRODUCTION_NOTES_PARTIALLY_FAILED'
    && error.failures.length === 1 && error.failures[0].assetId === 'draft-new');
  assert.equal(calls.filter((id) => id === 'draft-existing').length, 1);
  assert.equal(calls.filter((id) => id === 'draft-new').length, 6);
  await assert.rejects(f.service(async () => assert.fail('restart is not a new retry grant')).generateProductionNoteDraft(f.request({ operationId: 'inspect-restart' })),
    { code: 'PRODUCTION_NOTES_PARTIALLY_FAILED' });
  const retried = [];
  const result = await f.service(async (invocation) => {
    retried.push(invocation.input.assetId);
    return { output: { productionNotes: '补齐后的说明' }, toolCalls: [] };
  }).generateProductionNoteDraft(f.request({ operationId: 'retry-missing', retryOperationId: 'continue-five' }));
  assert.deepEqual(retried, ['draft-new']);
  assert.deepEqual(result.assets.map((a) => a.productionNotes), ['已完成说明', '补齐后的说明']);
  await f.unchanged();
});

for (const threadOnly of [false, true]) test(`a recovered production note preserves its original ${threadOnly ? 'thread-only' : 'exact turn'} identity without replacement`, async t => {
  const f = await fixture(t);
  const request = f.request({ initialNotesByAssetId: { 'draft-existing': '保留已完成说明' } });
  await assert.rejects(f.service(async invocation => {
    await invocation.recordThreadIdentity({ threadId: 'recover-thread' });
    const persisted = await new ProductionNoteDraftStore(f.root).readCurrent();
    assert.equal(persisted.document.entries.find(entry => entry.assetId === 'draft-new').uncertainDispatch.threadId, 'recover-thread');
    if (!threadOnly) await invocation.recordInvocationIdentity({ threadId: 'recover-thread', turnId: 'recover-turn' });
    throw Object.assign(new Error('connection lost'), { outcomeUnknown: true, threadId: 'recover-thread', ...(threadOnly ? {} : { turnId: 'recover-turn' }) });
  }).generateProductionNoteDraft(request));
  const result = await f.service(async () => assert.fail('must use exact completed receipt'), async identity => ({
    status: 'terminal_reconciled', ...identity, turnId: 'recover-turn', turnStatus: 'completed', toolCalls: [], output: { productionNotes: '原请求完成的设计说明' }
  })).generateProductionNoteDraft({ ...request, operationId: 'recover' });
  assert.equal(result.assets.find(asset => asset.assetId === 'draft-new').productionNotes, '原请求完成的设计说明');
});

test('editable generation never redispatches an unknown exact turn until failed-terminal reconciliation', async (t) => {
  const f = await fixture(t);
  const request = () => f.request({ initialNotesByAssetId: { 'draft-existing': '复用说明' } });
  let calls = 0;
  await assert.rejects(f.service(async (invocation) => {
    calls++;
    await invocation.recordInvocationIdentity({ threadId: 'uncertain-thread', turnId: 'uncertain-turn' });
    throw Object.assign(new Error('lost response'), { outcomeUnknown: true, threadId: 'uncertain-thread', turnId: 'uncertain-turn' });
  }).generateProductionNoteDraft(request()), { code: 'PRODUCTION_NOTES_PARTIALLY_FAILED' });
  assert.equal((await new ProductionNoteDraftStore(f.root).readCurrent()).document.entries[1].uncertainDispatch.threadId, 'uncertain-thread');
  await assert.rejects(f.service(async () => { calls++; }).generateProductionNoteDraft(request()),
    (error) => error.failures[0].code === 'PRODUCTION_NOTE_INVOCATION_OUTCOME_UNKNOWN');
  assert.equal(calls, 1);
  const result = await f.service(async () => { calls++; return { output: { productionNotes: '已核销失败后重试结果' }, toolCalls: [] }; },
    async ({ threadId, turnId }) => ({ status: 'terminal_reconciled', turnStatus: 'failed', threadId, turnId }))
    .generateProductionNoteDraft(request());
  assert.equal(calls, 2); assert.equal(result.assets[1].productionNotes, '已核销失败后重试结果');
  await f.unchanged();
});

test('world or initial-note identity mismatch fails before draft initialization or Agent admission', async (t) => {
  const f = await fixture(t), service = f.service(async () => assert.fail('must not dispatch'));
  await assert.rejects(service.generateProductionNoteDraft(f.request({ world: { ...f.world, sourceSeal: { ...f.world.sourceSeal, sealHash: 'b'.repeat(64) } } })), { code: 'WORLD_OVERVIEW_SOURCE_MISMATCH' });
  await assert.rejects(service.generateProductionNoteDraft(f.request({ initialNotesByAssetId: { 'different-basis': 'wrong note' } })), { code: 'PRODUCTION_NOTE_DRAFT_SOURCE_MISMATCH' });
  assert.equal(await new ProductionNoteDraftStore(f.root).readCurrent(), null);
  assert.deepEqual(f.admissions, []);
});
