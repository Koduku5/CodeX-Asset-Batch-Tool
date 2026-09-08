import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { prepareStyleFixture } from './support/gallery-style-fixture.mjs';
import { png, revisedPng } from './support/gallery-product-fixture.mjs';
import { createGalleryApiClient } from '../src/server/gallery-api-client.mjs';
import { createGalleryGenerationConfigService } from '../src/server/gallery-generation-config-service.mjs';
import { createGalleryApiGenerationService } from '../src/server/gallery-api-generation-service.mjs';
import { createGalleryRevisionService } from '../src/server/gallery-revision-service.mjs';
import { readImageRevisionQueue } from '../engine/scripts/lib/image-revision/queue-store.mjs';
import { readImageRevisionProgress } from '../engine/scripts/lib/image-revision/progress-contracts.mjs';
import { getImageRevisionPaths } from '../engine/scripts/lib/image-revision/paths.mjs';
import { selectImageRevisionJob } from '../engine/scripts/lib/image-revision/job-selection.mjs';
import { DEFAULT_TURNAROUND_TEMPLATE } from '../src/shared/derivation-preset-contract.mjs';
import { summarizeRevisionBatches } from '../src/server/gallery/revision-supervisor-state.mjs';

test('saved preset executes the frozen explicit API model and recovers remote task without duplicate generation or group registration', async (t) => {
  const f = await prepareStyleFixture(t);
  const submitted = []; const uploads = []; let failPoll = true; let terminalFailure = false;
  const server = createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const send = (data) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(data)); };
    if (req.url === '/api/v1/auth/login') return send({ token: 'test-session-secret' });
    if (req.url === '/api/v1/projects?owner=me') return send([{ id: 'remote-project', name: '测试远端项目' }]);
    if (req.url === '/api/v1/models') return send(['model-a', 'model-b'].map((id) => ({ id, name: id, capability: 'image_generation' })));
    if (req.url === '/api/v1/images/upload') { uploads.push(body); return send({ url: '/reference.png' }); }
    if (req.url === '/api/v1/ai/image-gen') { submitted.push(JSON.parse(body)); return send({ task_id: `remote-task-${submitted.length}` }); }
    if (req.url.startsWith('/api/v1/ai/task-result/remote-task-')) {
      if (failPoll) { failPoll = false; req.socket.destroy(); return; }
      if (terminalFailure) { terminalFailure = false; return send({ status: 'failed' }); }
      return send({ status: 'completed', images: ['/result.png'] });
    }
    if (req.url === '/result.png') { res.setHeader('content-type', 'image/png'); return res.end(revisedPng); }
    res.statusCode = 404; send({ message: 'not found' });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const client = createGalleryApiClient({ pollIntervalMs: 1 });
  const makeConfig = () => createGalleryGenerationConfigService({ resolveProjectRoot: async () => f.root, client });
  let configuration = makeConfig();
  await configuration.put({ projectId: 'p', backend: 'api' });
  await assert.rejects(configuration.freeze({ projectId: 'p' }), { code: 'API_RECONNECT_REQUIRED' });
  await configuration.connect({ projectId: 'p', baseUrl, username: 'artist', password: 'never-persist-this' });
  const setting = { projectId: 'p', backend: 'api', baseUrl, username: 'artist', remoteProjectId: 'remote-project',
    modelId: 'model-a', imageSize: '2K', aspectRatio: '16:9', maxWorkers: 2 };
  await assert.rejects(configuration.put({ ...setting, modelId: 'unknown-model' }), { code: 'API_MODEL_SELECTION_REQUIRED' });
  await configuration.put(setting);
  let runner = createGalleryApiGenerationService({ resolveProjectRoot: async () => f.root, configuration, client });
  const createService = (config) => createGalleryRevisionService({ galleryService: f.gallery, resolveProjectRoot: async () => f.root,
    materializeProjectRuntime: async () => {}, freezeExecution: config.freeze,
    readPresetState: async () => ({ activePresetId: 'suite', presets: [{ id: 'suite', derivationPresets: [DEFAULT_TURNAROUND_TEMPLATE] }] }) });
  const batch = await createService(configuration).createDerivationBatch({ projectId: 'p', requestId: 'a'.repeat(32),
    presetId: DEFAULT_TURNAROUND_TEMPLATE.id, items: [{ source: { imageId: f.imageId } }] });
  const queue = await readImageRevisionQueue(f.root); const task = queue.items[0];
  assert.equal(task.executionSnapshot.modelId, 'model-a');
  await configuration.put({ ...setting, modelId: 'model-b' });
  runner.reconcile({ projectId: 'p' }); await runner.wait({ projectId: 'p' });
  let progress = await readImageRevisionProgress(getImageRevisionPaths(f.root));
  assert.equal(progress.items[task.imageId].status, 'failed');
  assert.equal(progress.items[task.imageId].api.taskId, 'remote-task-1');
  assert.equal(submitted.length, 1); assert.equal(submitted[0].model_id, 'model-a');
  assert.equal(submitted[0].prompt, task.effectivePrompt);
  assert.equal(submitted[0].aspect_ratio, task.parameters.aspectRatio);
  assert.equal(submitted[0].image_size, '2K'); assert.equal(submitted[0].project_id, 'remote-project');
  assert.ok(uploads[0].includes(png));
  assert.equal(selectImageRevisionJob({ queue, progress }).selected, null);
  assert.deepEqual(summarizeRevisionBatches(queue, progress).groups, []);
  // A fresh process-equivalent config service has metadata but no credentials.
  configuration = makeConfig();
  await assert.rejects(configuration.session({ projectId: 'p', snapshot: task.executionSnapshot }), { code: 'API_RECONNECT_REQUIRED' });
  await configuration.connect({ projectId: 'p', baseUrl, username: 'artist', password: 'never-persist-this' });
  runner = createGalleryApiGenerationService({ resolveProjectRoot: async () => f.root, configuration, client });
  await runner.retry({ projectId: 'p', batchId: batch.batchId }); await runner.wait({ projectId: 'p' });
  progress = await readImageRevisionProgress(getImageRevisionPaths(f.root));
  assert.equal(progress.items[task.imageId].status, 'completed', progress.items[task.imageId].error);
  assert.equal(progress.items[task.imageId].backend, 'api');
  assert.equal(progress.items[task.imageId].modelId, 'model-a');
  assert.equal(submitted.length, 1); assert.equal(uploads.length, 1);
  await f.gallery.reconcile({ projectId: 'p' });
  const group = await f.gallery.getImageGroup({ projectId: 'p', groupId: task.imageOwner.productId });
  assert.equal(group.currentVersion.imageId, task.imageId);
  assert.equal((await f.gallery.getStyle({ projectId: 'p', galleryStyleId: task.imageOwner.galleryStyleId })).currentImageId, f.imageId);
  runner.reconcile({ projectId: 'p' }); await runner.wait({ projectId: 'p' });
  assert.equal(submitted.length, 1);
  terminalFailure = true;
  const later = await createService(configuration).createDerivationBatch({ projectId: 'p', requestId: 'b'.repeat(32),
    presetId: DEFAULT_TURNAROUND_TEMPLATE.id, items: [{ source: { imageId: f.imageId } }] });
  runner.reconcile({ projectId: 'p' }); await runner.wait({ projectId: 'p' });
  const laterTask = (await readImageRevisionQueue(f.root)).items.find((item) => item.batchId === later.batchId);
  assert.equal((await readImageRevisionProgress(getImageRevisionPaths(f.root))).items[laterTask.imageId].failureCode, 'API_TASK_FAILED');
  await runner.retry({ projectId: 'p', batchId: later.batchId }); await runner.wait({ projectId: 'p' });
  assert.equal((await readImageRevisionProgress(getImageRevisionPaths(f.root))).items[laterTask.imageId].status, 'completed');
  assert.equal(submitted.length, 3);
  assert.equal(submitted[1].model_id, 'model-b'); assert.equal(submitted[2].model_id, 'model-b');
  assert.notEqual(submitted[1].request_id, submitted[2].request_id);
  await f.gallery.reconcile({ projectId: 'p' });
  const versions = await f.gallery.getImageGroup({ projectId: 'p', groupId: task.imageOwner.productId });
  assert.equal(1 + versions.historyVersions.length, 2);
  const saved = await readFile(join(f.root, '.ka/state/gallery-generation/configuration.json'), 'utf8');
  assert.ok(!saved.includes('never-persist-this') && !saved.includes('test-session-secret'));
  await f.unchanged();
});
