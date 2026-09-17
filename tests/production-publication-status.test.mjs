import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'vite';
import { createWorkbenchFixture } from './fixtures/production-workbench.mjs';
import { readProductionWorkbench } from '../src/server/production-workbench-service.mjs';
import { inspectReviewedProductionProof } from '../src/server/production-publication-proof.mjs';
import { readProductionPublicationStatus } from '../src/server/production-publication-status.mjs';
import { readProductionWorkbenchStatus } from '../src/server/production-workbench-status.mjs';
import { initialProductionContent, noteBinding, readProductionContent,
  writeProductionContent } from '../src/server/production-workbench-storage.mjs';
import { createProductionWorkbenchOperations } from '../src/server/production-workbench-operations.mjs';
import { currentScreenplayStoragePaths, projectOwnerPath } from '../engine/scripts/lib/project-storage-layout.mjs';
import { deriveScreenplayRuntimeProjection } from '../src/ui/features/workbench/screenplay-task-control.mjs';

test('monitor verifies the current publication files without completing the historical Agent run', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-publication-status-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const f = await createWorkbenchFixture(root), projectId = f.project.projectId;
  await f.supervisor.startReview({ projectId });
  const before = await f.supervisor.getStatus({ projectId });
  assert.equal(before.productionPublication, null);
  let data = await readProductionWorkbench(f.project);
  const state = initialProductionContent(data);
  state.world = { genre: '悬疑', text: '人工核定世界观全文。' };
  for (const a of data.assets.filter((a) => !a.isReuse)) state.notes[a.key] = { ...noteBinding(a), text: `${a.assetName}完整说明。`, manual: true };
  await writeProductionContent(f.project.projectRoot, state);
  data = await readProductionWorkbench(f.project);
  const operations = createProductionWorkbenchOperations({ workspace: f.workspace, supervisor: f.supervisor, delivery: {} });
  const request = { projectId, operationId: 'monitor-publication', expectedRevision: data.production.revision };
  data = await operations.lock(request);
  const after = await f.supervisor.getStatus({ projectId });
  assert.deepEqual(after.run, before.run);
  assert.equal(after.productionPublication.state, 'published');
  assert.equal(after.productionPublication.verified, true);
  const storage = currentScreenplayStoragePaths(projectOwnerPath(f.project.projectRoot, 'screenplay'));
  const proof = await inspectReviewedProductionProof({
    projectRoot: f.project.projectRoot,
    operationId: request.operationId,
    expectedResult: data.production.lock.result
  });
  assert.deepEqual(proof.result, data.production.lock.result);
  for (const path of [
    storage.formalAssets,
    storage.worldOverview,
    storage.workbookScope,
    data.production.lock.result.workbookPath
  ]) {
    const original = await readFile(path);
    await writeFile(path, Buffer.concat([original, Buffer.from('\n')]));
    const changed = await readProductionPublicationStatus(f.project);
    assert.equal(changed.verified, false);
    assert.equal(changed.state, 'failed');
    assert.equal((await readProductionWorkbenchStatus(f.project)).production.lock.state, 'failed');
    await writeFile(path, original);
  }
  const receiptBytes = await readFile(proof.receiptPath);
  const receipt = JSON.parse(receiptBytes);
  await writeFile(proof.receiptPath, `${JSON.stringify({
    ...receipt,
    workbookPath: join(f.project.projectRoot, '输出', '其他资产表.xlsx')
  }, null, 2)}\n`);
  await assert.rejects(operations.lock(request), /资产表发布回执路径无效/u);
  assert.equal((await readProductionPublicationStatus(f.project)).error, '资产表发布路径与当前项目不一致');
  assert.equal((await readProductionWorkbenchStatus(f.project)).production.lock.error, '资产表发布路径与当前项目不一致');
  await writeFile(proof.receiptPath, receiptBytes);

  let saved = await readProductionContent(f.project.projectRoot);
  const publishedResult = saved.lock.result;
  saved.lock.result = { ...publishedResult, workbookSha256: '0'.repeat(64) };
  await writeProductionContent(f.project.projectRoot, saved);
  assert.equal(
    (await readProductionPublicationStatus(f.project)).error,
    '当前制作资料与资产表发布记录不一致，请在工作台核对'
  );
  assert.equal(
    (await readProductionWorkbenchStatus(f.project)).production.lock.error,
    '当前制作资料与资产表发布记录不一致，请在工作台核对'
  );
  saved = await readProductionContent(f.project.projectRoot);
  saved.lock.result = publishedResult;
  await writeProductionContent(f.project.projectRoot, saved);
  assert.equal((await readProductionPublicationStatus(f.project)).verified, true);
  data = await readProductionWorkbench(f.project);
  const target = data.assets.find((a) => !a.isReuse);
  await operations.saveAsset({ projectId, operationId: 'edit-after-publication', expectedRevision: data.production.revision, assetKey: target.key, text: '等待下一次锁定的新说明。' });
  const edited = await f.supervisor.getStatus({ projectId });
  assert.equal(edited.productionPublication.state, 'idle');
  assert.equal(edited.productionPublication.verified, false);
  assert.deepEqual(edited.run, before.run);
});

test('production publication is the only delivery state used by monitor continuation', async () => {
  assert.equal(deriveScreenplayRuntimeProjection({ status: { run: { lifecycle: 'paused' }, analysisReady: true, productionPublication: { state: 'published', verified: true } } }).deliveryFinished, true);
  for (const state of ['idle', 'publishing', 'failed']) {
    const derived = deriveScreenplayRuntimeProjection({ status: { run: { lifecycle: 'completed' }, productionPublication: { state, verified: false } } });
    assert.equal(derived.deliveryFinished, false);
  }
  const server = await createServer({ configFile: false, appType: 'custom', logLevel: 'silent', root: resolve('.'), resolve: { alias: { '@': resolve('src/ui') } }, server: { middlewareMode: true, watch: null } });
  try {
    const { useScreenplayPipelineActions } = await server.ssrLoadModule('/src/ui/features/workbench/use-screenplay-pipeline-actions.ts');
    for (const state of ['idle', 'publishing', 'failed', 'published']) {
      let opened = 0;
      const actions = useScreenplayPipelineActions({ projectId: 'p', notify() {}, openProductionWorkbench: () => opened++, productionPublication: { state }, publicationFinished: state === 'published',
        cases: [], stageComplete: () => true, lifecycle: 'paused',
        runtimeProjection: deriveScreenplayRuntimeProjection({ status: { productionPublication: { state } } }) });
      await actions.startOrContinue(); await actions.activateStage('excel'); await actions.recover();
      assert.equal(opened, 3, 'all routes return to the existing production workbench');
    }
  } finally { await server.close(); }
});
