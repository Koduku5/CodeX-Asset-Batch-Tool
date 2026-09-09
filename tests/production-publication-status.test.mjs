import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'vite';
import { createWorkbenchFixture } from './fixtures/production-workbench.mjs';
import { readProductionWorkbench } from '../src/server/production-workbench-service.mjs';
import { readProductionPublicationStatus } from '../src/server/production-publication-status.mjs';
import { initialProductionContent, noteBinding, writeProductionContent } from '../src/server/production-workbench-storage.mjs';
import { createProductionWorkbenchOperations } from '../src/server/production-workbench-operations.mjs';
import { currentScreenplayStoragePaths, projectOwnerPath } from '../engine/scripts/lib/project-storage-layout.mjs';
import { deriveScreenplayDeliveryStatus } from '../src/ui/features/workbench/screenplay-delivery-status.mjs';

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
  data = await operations.lock({ projectId, operationId: 'monitor-publication', expectedRevision: data.production.revision });
  const after = await f.supervisor.getStatus({ projectId });
  assert.deepEqual(after.run, before.run);
  assert.equal(after.productionPublication.state, 'published');
  assert.equal(after.productionPublication.verified, true);
  const storage = currentScreenplayStoragePaths(projectOwnerPath(f.project.projectRoot, 'screenplay'));
  for (const path of [storage.worldOverview, storage.workbookScope, data.production.lock.result.workbookPath]) {
    const original = await readFile(path);
    await writeFile(path, Buffer.concat([original, Buffer.from('\n')]));
    const changed = await readProductionPublicationStatus(f.project);
    assert.equal(changed.verified, false);
    assert.equal(changed.state, 'failed');
    await writeFile(path, original);
  }
  assert.equal((await readProductionPublicationStatus(f.project)).verified, true);
  const target = data.assets.find((a) => !a.isReuse);
  await operations.saveAsset({ projectId, operationId: 'edit-after-publication', expectedRevision: data.production.revision, assetKey: target.key, text: '等待下一次锁定的新说明。' });
  const edited = await f.supervisor.getStatus({ projectId });
  assert.equal(edited.productionPublication.state, 'idle');
  assert.equal(edited.productionPublication.verified, false);
  assert.deepEqual(edited.run, before.run);
});

test('modern publication never routes monitor continuation through legacy Excel recovery', async () => {
  assert.equal(deriveScreenplayDeliveryStatus({ run: { lifecycle: 'paused' }, mergeBlocks: [{ status: 'committed' }], productionPublication: { state: 'published', verified: true } }, true).deliveryFinished, true);
  for (const state of ['idle', 'publishing', 'failed']) {
    const derived = deriveScreenplayDeliveryStatus({ run: { lifecycle: 'completed' }, productionPublication: { state, verified: false } }, true);
    assert.equal(derived.deliveryFinished, false);
    assert.equal(derived.completionRecoveryRequired, false);
  }
  assert.equal(deriveScreenplayDeliveryStatus({ run: { lifecycle: 'paused' }, mergeBlocks: [{ status: 'committed' }] }, true).completionRecoveryRequired, true);
  const server = await createServer({ configFile: false, appType: 'custom', logLevel: 'silent', root: resolve('.'), resolve: { alias: { '@': resolve('src/ui') } }, server: { middlewareMode: true, watch: null } });
  try {
    const { useScreenplayPipelineActions } = await server.ssrLoadModule('/src/ui/features/workbench/use-screenplay-pipeline-actions.ts');
    for (const state of ['idle', 'publishing', 'failed', 'published']) {
      let opened = 0;
      const actions = useScreenplayPipelineActions({ projectId: 'p', notify() {}, openProductionWorkbench: () => opened++, productionPublication: { state }, publicationFinished: state === 'published', completionRecoveryRequired: false,
        cases: [], stageComplete: () => true, lifecycle: 'paused' });
      await actions.startOrContinue(); await actions.activateStage('excel'); await actions.recover();
      assert.equal(opened, 3, 'all routes return to the existing workbench, without fetching a legacy mutation');
    }
  } finally { await server.close(); }
});
