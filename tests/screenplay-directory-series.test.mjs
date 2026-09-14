import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkbenchFixture } from './fixtures/production-workbench.mjs';
import { directoryWithSeries } from '../src/server/screenplay-pipeline/directory-series-context.mjs';
import { readEpisodeDirectoryPage } from '../src/server/screenplay-pipeline/episode-directory-context.mjs';
import { readProductionWorkbench } from '../src/server/production-workbench-service.mjs';
import { preflightSeriesSeal } from '../src/server/screenplay-pipeline/series-run.mjs';

test('series query offers the latest frozen version explicitly without counting unused library assets', () => {
  const snapshot = { entities: [{ entityId: 'person', name: '旧人', category: 'characters', aliases: [{ name: '先生', evidenceIds: ['source'] }] }],
    visuals: [1, 2].map(version => ({ entityId: 'person', visualId: 'uniform', version, name: `旧人【制服${version}】`, scriptSetting: '来源描述' })) };
  const directory = directoryWithSeries(null, snapshot, 'f'.repeat(64));
  assert.equal(directory.committedEpisodes, 0);
  assert.deepEqual(directory.bindings, []);
  const page = readEpisodeDirectoryPage(directory);
  assert.equal(page.entities[0].source, 'frozen_series');
  assert.equal(page.visuals[0].frozenSource.version, 2);
  assert.equal(page.visuals.length, 1);
  assert.equal(directoryWithSeries(null, null, 'f'.repeat(64)), null);
});

test('linked season keeps frozen reuse read-only and detects library changes before sealing', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ka-directory-series-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const f = await createWorkbenchFixture(root), projectId = f.project.projectId;
  const status = await f.supervisor.getStatus({ projectId });
  assert.equal(status.assetDirectory.committedEpisodes, 3);
  assert.deepEqual(status.mergeBlocks, []);
  assert.equal(f.calls.merge, 0);
  const directory = status.assetDirectory;
  assert.equal(directory.visuals.length, 3);
  const reused = directory.visuals.find(visual => visual.seriesVisual);
  assert.ok(reused);
  assert.equal(reused.seriesVisual.version, 1);
  assert.equal(reused.occurrenceFacts.length, 1);
  assert.ok(directory.seriesSnapshotHash);
  const review = await f.supervisor.startReview({ projectId });
  const data = await readProductionWorkbench(f.project);
  const source = data.assets.find(asset => asset.isReuse);
  assert.equal(source.assetName, '老王【灰色常服】');
  assert.match(source.productionNotes, /来源季完整制作说明/);
  assert.equal(data.production.assetsByKey[source.key].canEdit, false);
  const original = await readFile(join(await f.library.path(f.project.seriesAssets.seriesId), 'library.json'));
  await preflightSeriesSeal(f.workspace, f.project, review.draft.reference);
  assert.deepEqual(await readFile(join(await f.library.path(f.project.seriesAssets.seriesId), 'library.json')), original);
  const changed = JSON.parse(original); changed.visuals[0].productionNotes = '另一操作变更来源'; changed.revision++;
  await writeFile(join(await f.library.path(f.project.seriesAssets.seriesId), 'library.json'), JSON.stringify(changed));
  await assert.rejects(preflightSeriesSeal(f.workspace, f.project, review.draft.reference), { code: 'SERIES_RECHECK_REQUIRED' });
  assert.equal((await readProductionWorkbench(f.project)).assets.find(asset => asset.isReuse).productionNotes, source.productionNotes);
});
