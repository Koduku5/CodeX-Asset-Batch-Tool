import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkbenchFixture } from './fixtures/production-workbench.mjs';
import { createProductionWorkbenchOperations } from '../src/server/production-workbench-operations.mjs';
import { readProductionWorkbench } from '../src/server/production-workbench-service.mjs';
import { initialProductionContent, noteBinding, writeProductionContent } from '../src/server/production-workbench-storage.mjs';
import { createScreenplayPipelineDeliveryService } from '../src/server/screenplay-pipeline-delivery-service.mjs';
import { generateWorldOverview } from '../src/server/screenplay-pipeline/world-overview-service.mjs';
import { currentScreenplayStoragePaths, projectOwnerPath } from '../engine/scripts/lib/project-storage-layout.mjs';

test('old public delivery cannot bypass editable, failed or published workbench authority', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-legacy-production-guard-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const f = await createWorkbenchFixture(root), projectId = f.project.projectId;
  await f.supervisor.startReview({ projectId });
  let data = await readProductionWorkbench(f.project);
  const state = initialProductionContent(data);
  state.world = { genre: '悬疑', text: '人工锁定世界观，禁止旧入口重新生成。' };
  for (const asset of data.assets.filter((a) => !a.isReuse)) state.notes[asset.key] = {
    ...noteBinding(asset), text: `${asset.assetName}：人工核定制作全文`, manual: true
  };
  await writeProductionContent(f.project.projectRoot, state);
  let noteCalls = 0;
  const delivery = createScreenplayPipelineDeliveryService({ workspace: f.workspace, supervisor: f.supervisor,
    withWorkbookRepairAdmission: async (_id, operation) => operation(),
    runProductionNoteTurn: async () => { noteCalls++; throw new Error('must not invoke'); } });
  const blocked = async (phase) => {
    const commands = [
      () => f.supervisor.generateWorldOverview({ projectId, operationId: `old-world-${phase}` }),
      () => generateWorldOverview({ projectRoot: f.project.projectRoot, operationId: `direct-world-${phase}` }),
      () => delivery.generateProductionNotes({ projectId, operationId: `old-notes-${phase}` }),
      () => delivery.generateExcel({ projectId, operationId: `old-excel-${phase}` }),
      () => delivery.finish({ projectId, operationId: `old-finish-${phase}` })
    ];
    for (const command of commands) await assert.rejects(command(), { code: 'PRODUCTION_WORKBENCH_REQUIRED', status: 409 });
    assert.equal(f.calls.world, 0);
    assert.equal(noteCalls, 0);
  };
  await blocked('editing');
  let injectFailure = true;
  const operations = createProductionWorkbenchOperations({ workspace: f.workspace, supervisor: f.supervisor, delivery,
    publicationOptions: { maybeFault: (point) => {
      if (injectFailure && point === 'after_identity_sealed') throw new Error('fixture publication interruption');
    } } });
  data = await readProductionWorkbench(f.project);
  const request = { projectId, operationId: 'reviewed-final', expectedRevision: data.production.revision };
  await assert.rejects(operations.lock(request), /fixture publication interruption/);
  await blocked('failed');
  injectFailure = false;
  data = await operations.lock(request);
  assert.equal(data.production.lock.state, 'published');
  const storage = currentScreenplayStoragePaths(projectOwnerPath(f.project.projectRoot, 'screenplay'));
  const paths = [storage.formalAssets, storage.worldOverview, data.production.lock.result.workbookPath];
  const before = await Promise.all(paths.map((path) => readFile(path)));
  await blocked('published');
  assert.deepEqual(await Promise.all(paths.map((path) => readFile(path))), before);
  assert.equal((await operations.lock(request)).production.lock.state, 'published', 'workbench exact publication retry still succeeds');
});
