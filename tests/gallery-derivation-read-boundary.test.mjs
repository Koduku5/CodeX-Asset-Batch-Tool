import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { createServerServices } from '../src/server/server-services.mjs';
import { createGalleryRevisionService } from '../src/server/gallery-revision-service.mjs';
import { createGalleryApiRouteHandler } from '../src/server/routes/api/gallery-api-routes.mjs';
import * as http from '../src/server/server-http.mjs';
import { prepareStyleFixture } from './support/gallery-style-fixture.mjs';
import { DEFAULT_TURNAROUND_TEMPLATE } from '../src/shared/derivation-preset-contract.mjs';
import { readImageRevisionQueue } from '../engine/scripts/lib/image-revision/queue-store.mjs';
import { readDerivationBatches } from '../engine/scripts/lib/image-revision/derivation-batch-store.mjs';

test('composed Gallery API reads empty derivations without materializing project runtime', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-derivation-read-boundary-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const engineRoot = join(root, 'engine');
  await mkdir(join(engineRoot, 'assets'), { recursive: true });
  const services = createServerServices({ engineRoot, softwareRoot: join(root, 'software') });
  const project = await services.softwareWorkspace.createProject('Empty Gallery');
  await services.ensureReady();
  let runtimeCalls = 0;
  services.softwareWorkspace.materializeProjectRuntime = async () => {
    runtimeCalls += 1;
    throw Object.assign(new Error('shared-assets directory is being observed'), { code: 'EPERM' });
  };
  const handler = createGalleryApiRouteHandler(http);
  for (const resource of ['revisions', 'derivation-batches']) {
    const url = `/api/projects/${project.projectId}/gallery/${resource}`;
    const request = Object.assign(Readable.from([]), { method: 'GET', url, headers: {} });
    let status;
    let body;
    await handler(request, {
      writeHead: (value) => { status = value; },
      end: (value) => { body = JSON.parse(value); },
    }, url, services);
    assert.equal(status, 200);
    assert.equal(body.ok, true);
    assert.deepEqual(body.data.batches, []);
  }
  assert.equal(runtimeCalls, 0);
});

test('new saved-preset inputs still materialize, but frozen batch reads and replay do not', async (t) => {
  const f = await prepareStyleFixture(t);
  let runtimeCalls = 0;
  let runtimeFailure = null;
  const service = createGalleryRevisionService({
    galleryService: f.gallery,
    resolveProjectRoot: async () => f.root,
    materializeProjectRuntime: async () => { runtimeCalls += 1; if (runtimeFailure) throw runtimeFailure; },
    readPresetState: async () => ({ activePresetId: 'suite-a', presets: [{ id: 'suite-a', derivationPresets: [{ ...DEFAULT_TURNAROUND_TEMPLATE }] }] }),
  });
  const input = { projectId: 'p', requestId: 'c'.repeat(32), presetId: DEFAULT_TURNAROUND_TEMPLATE.id, items: [{ source: { imageId: f.imageId } }] };
  const created = await service.createDerivationBatch(input);
  assert.ok(runtimeCalls > 0, 'new input must pass existing selection materialization');
  const before = await readImageRevisionQueue(f.root);
  runtimeCalls = 0;
  runtimeFailure = Object.assign(new Error('runtime temporarily unavailable'), { code: 'EPERM' });
  const listed = await service.listDerivationBatches({ projectId: 'p' });
  assert.equal(listed.batches[0].batchId, created.batchId);
  assert.equal((await service.createDerivationBatch(input)).batchId, created.batchId);
  assert.equal(runtimeCalls, 0);
  assert.deepEqual(await readImageRevisionQueue(f.root), before);
  await assert.rejects(service.createDerivationBatch({ ...input, requestId: 'd'.repeat(32) }), runtimeFailure);
  assert.ok(runtimeCalls > 0);
  assert.equal((await readDerivationBatches(f.root)).batches.length, 1);
  assert.deepEqual(await readImageRevisionQueue(f.root), before);
});
