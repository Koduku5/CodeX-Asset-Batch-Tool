import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkbenchFixture } from './fixtures/production-workbench.mjs';
import { readProductionWorkbench } from '../src/server/production-workbench-service.mjs';
import { initialProductionContent, noteBinding, writeProductionContent } from '../src/server/production-workbench-storage.mjs';
import { createProductionWorkbenchOperations } from '../src/server/production-workbench-operations.mjs';
import { readModernFormalIdentity } from '../src/server/gallery/modern-formal-identity.mjs';
import { screenplayPipelinePaths } from '../src/server/screenplay-pipeline/contracts.mjs';
import { projectHistoricalSnapshot, hydrateHistoricalFacts } from '../src/server/screenplay-pipeline/historical-retrieval.mjs';
import { loadArtifactTool } from '../engine/scripts/lib/load_artifact_tool.mjs';

test('public review defaults support undo, lock and next-season projection without rewriting adopted history', async t => {
  const root = await mkdtemp(join(tmpdir(), 'production-default-')); t.after(() => rm(root, { recursive: true, force: true }));
  const f = await createWorkbenchFixture(root), projectId = f.project.projectId;
  const initial = await f.supervisor.startReview({ projectId });
  const white = initial.draft.assets.find(asset => asset.assetName.includes('白色礼服'));
  assert.equal(white.defaultAssessment.source, 'agent', 'the operation assessment reaches the review draft');
  let revision = initial.draft.reference;
  const choose = async operationId => {
    const next = await f.supervisor.applyReviewCommand({ projectId, sourceRevision: revision, operationId,
      command: { type: 'set_default_form', identityCandidateId: white.identity.identityCandidateId, draftAssetId: white.draftAssetId } });
    revision = next.draft.reference; return next;
  };
  await choose('choose-default');
  assert.equal((await readProductionWorkbench(f.project)).assets.find(asset => asset.draftAssetId === white.draftAssetId).defaultAssessment.source, 'manual');
  const undone = await f.supervisor.undoReview({ projectId, sourceRevision: revision, operationId: 'undo-default' });
  revision = undone.draft.reference;
  assert.equal(undone.draft.assets.find(asset => asset.draftAssetId === white.draftAssetId).defaultAssessment.status, 'undetermined');
  await choose('choose-again');
  let data = await readProductionWorkbench(f.project);
  const state = initialProductionContent(data);
  state.world = { genre: '悬疑', text: '人工核定背景。' };
  for (const asset of data.assets.filter(asset => !asset.isReuse)) state.notes[asset.key] = {
    ...noteBinding(asset), text: `${asset.assetName}的人工制作说明`, manual: true };
  await writeProductionContent(f.project.projectRoot, state);
  data = await readProductionWorkbench(f.project);
  const original = await f.library.read(f.project.seriesAssets.seriesId);
  const operations = createProductionWorkbenchOperations({ workspace: f.workspace, supervisor: f.supervisor, delivery: {} });
  const locked = await operations.lock({ projectId, operationId: 'default-lock', expectedRevision: data.production.revision });
  const { FileBlob, SpreadsheetFile } = await loadArtifactTool();
  const workbook = await SpreadsheetFile.importXlsx(await FileBlob.load(locked.production.lock.result.workbookPath));
  const rows = workbook.worksheets.getItem('角色').getUsedRange(true).values;
  const marker = rows[0].indexOf('基础形态'), reason = rows[0].indexOf('基础形态依据');
  for (const [name, expected] of [['白色礼服', '是'], ['黑色校服', '否']]) {
    const row = rows.slice(1).find(row => row[1].includes(name));
    assert.equal(row[marker], expected);
    assert.equal(row[reason], '人工修正基础形态');
  }
  const published = await f.library.read(f.project.seriesAssets.seriesId);
  assert.deepEqual(published.visuals[0], original.visuals[0]);
  assert.equal(published.visuals.find(visual => visual.name.includes('白色礼服')).defaultAssessment.source, 'manual');
  assert.equal(published.visuals.find(visual => visual.name.includes('白色礼服')).isDefault, true);
  const paths = screenplayPipelinePaths(f.project.projectRoot);
  const modern = await readModernFormalIdentity({ id: projectId, projectRoot: f.project.projectRoot }, join(f.project.projectRoot, 'cache/screenplay'));
  assert.equal(modern.assets.find(asset => asset.assetName.includes('白色礼服')).isDefault, true);
  const query = projectHistoricalSnapshot(published, { ...f.project.seriesAssets, seasonNumber: 3 });
  // Simulate an unrelated newer/current draft pointer: retrieval must read the
  // seal's immutable revision directly and must not recover or rewrite CURRENT.
  const current = await readFile(paths.identityReviewCurrent);
  await writeFile(paths.identityReviewCurrent, '{"unrelated":"new draft"}');
  const localEntity = published.visuals.find(visual => visual.sourceProjectId === projectId).entityId;
  delete query.entities.find(entity => entity.entityId === localEntity).identityFacts;
  const hydrated = await hydrateHistoricalFacts({ workspace: f.workspace, snapshot: query, entityIds: [localEntity] });
  assert.ok(Array.isArray(hydrated.entities.find(entity => entity.entityId === localEntity).identityFacts));
  assert.equal((await readFile(paths.identityReviewCurrent, 'utf8')), '{"unrelated":"new draft"}');
  await writeFile(paths.identityReviewCurrent, current);
});
