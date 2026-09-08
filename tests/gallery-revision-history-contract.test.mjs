import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';
import { GalleryAdapter } from '../src/ui/services/gallery-adapter.mjs';
import { createGalleryApiRouteHandler } from '../src/server/routes/api/gallery-api-routes.mjs';
import * as http from '../src/server/server-http.mjs';

const imageId = `img-${'a'.repeat(64)}`;
const groupId = `grp-${'b'.repeat(64)}`;
const row = { imageId, groupId, assetId: 'CHAR-001-EP1', assetName: '小明（校服）', assetType: 'characters',
  currentImageId: `img-${'c'.repeat(64)}`, purpose: 'turnaround', purposeTitle: '三视图', revisionNumber: 2,
  createdAt: '2026-09-08T01:00:00.000Z', parentImageId: `img-${'d'.repeat(64)}`, parentDeleted: true,
  integrityStatus: 'available', lineageStatus: 'ok' };

test('review adapter and HTTP route preserve filters, group identity, numbering and single-delete scope', async () => {
  const calls = [];
  const handler = createGalleryApiRouteHandler(http);
  const galleryService = {
    listRevisionHistory: async (input) => { calls.push(input); return { version: 1, projectId: 'p', total: 1, nextOffset: null, items: [row] }; },
    deleteImages: async (input) => { calls.push(input); return { version: 1, deletedCount: 1, scope: input.scope }; }
  };
  const adapter = new GalleryAdapter({ fetchImpl: async (url, init) => {
    const request = Readable.from(init.body ? [Buffer.from(init.body)] : []);
    request.method = init.method; request.headers = init.headers; request.url = url;
    let status; let payload;
    await handler(request, { writeHead(value) { status = value; }, end(value) { payload = JSON.parse(value); } }, new URL(url, 'http://localhost').pathname, { galleryService });
    return { ok: status < 400, json: async () => payload };
  } });
  const history = await adapter.listRevisionHistory({ projectId: 'p', types: ['characters'], query: '小明', limit: 12, offset: 24 });
  assert.deepEqual(calls[0], { projectId: 'p', types: ['characters'], query: '小明', limit: '12', offset: '24' });
  assert.deepEqual(history.items, [row]);
  await adapter.deleteGalleryImages({ projectId: 'p', imageId, scope: 'single' });
  assert.deepEqual(calls[1], { projectId: 'p', imageId, scope: 'single' });
});

test('review adapter rejects a crossed project or unsafe version identity', async () => {
  for (const [projectId, item] of [['other', row], ['p', { ...row, imageId: '../outside' }], ['p', { ...row, revisionNumber: -1 }]]) {
    const adapter = new GalleryAdapter({ fetchImpl: async () => ({ ok: true, json: async () => ({ ok: true, data: { version: 1, projectId, total: 1, nextOffset: null, items: [item] } }) }) });
    await assert.rejects(adapter.listRevisionHistory({ projectId: 'p' }));
  }
});
