import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { createDesktopRouteHandler } from '../src/server/routes/desktop-routes.mjs';
import { HttpError, constantTimeTextEqual, exactRequestKeys, readJsonBody, requireMethod, sendJson, serviceHttpError } from '../src/server/server-http.mjs';
import { fixture } from './support/gallery-product-fixture.mjs';

test('native export uses project metadata and gallery admission; open failure remains a successful delivery', async (t) => {
  const f = await fixture(t);
  const destinationRoot = await mkdtemp(join(tmpdir(), 'native-gallery-export-'));
  t.after(() => rm(destinationRoot, { recursive: true, force: true }));
  const token = 'native-gallery-export-test';
  const handler = createDesktopRouteHandler({ HttpError, constantTimeTextEqual, exactRequestKeys,
    readJsonBody, requireMethod, sendJson, serviceHttpError });
  const request = (body, header = token) => Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]),
    { method: 'POST', headers: { 'x-ka-native-token': header, 'content-type': 'application/json' } });
  const response = () => ({ status: null, body: '', writeHead(status) { this.status = status; }, end(body) { this.body = body; } });
  let admitted = false, resolved = 0, attemptedOpen = null;
  const services = { ensureReady: async () => {}, galleryService: f.gallery,
    projectIndex: { resolveProject: async () => { resolved++; return { rootPath: f.root, metadata: { displayName: '真实项目名称', projectId: 'p' } }; } },
    projectExecutionCoordinator: { withGalleryMutationAdmission: async (id, operation) => { assert.equal(id, 'p'); admitted = true; return operation(); } } };
  const security = { nativeCapabilityToken: token, openDirectory: async (path) => { attemptedOpen = path; throw new Error('cannot open'); } };
  await assert.rejects(handler(request({ destinationRoot }, ''), response(), '/desktop/projects/p/export-gallery', services, security), { code: 'NATIVE_BRIDGE_TOKEN_REQUIRED' });
  assert.equal(resolved, 0); assert.deepEqual(await readdir(destinationRoot), []);
  await assert.rejects(handler(request({ destinationRoot, imageIds: [f.imageId] }), response(), '/desktop/projects/p/export-gallery', services, security), { code: 'INVALID_REQUEST' });
  const result = response();
  await handler(request({ destinationRoot }), result, '/desktop/projects/p/export-gallery', services, security);
  assert.equal(result.status, 200); assert.equal(admitted, true);
  const data = JSON.parse(result.body).data;
  assert.equal(data.fileCount, 1); assert.equal(data.opened, false);
  assert.equal(data.directory, join(await realpath(destinationRoot), '真实项目名称')); assert.equal(attemptedOpen, data.directory);
  const second = join(destinationRoot, 'another'); await mkdir(second);
  security.openDirectory = async (path) => { attemptedOpen = path; };
  const opened = response(); await handler(request({ destinationRoot: second }), opened, '/desktop/projects/p/export-gallery', services, security);
  assert.equal(JSON.parse(opened.body).data.opened, true);
});
