import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';
import { GalleryAdapter } from '../src/ui/services/gallery-adapter.mjs';
import { buildGalleryRevisionHistoryPage } from '../src/server/gallery/service-read-operations.mjs';
import { createGalleryApiRouteHandler } from '../src/server/routes/api/gallery-api-routes.mjs';
import * as http from '../src/server/server-http.mjs';

const imageId = `img-${'a'.repeat(64)}`;
const groupId = `grp-${'b'.repeat(64)}`;
const generation = 'e'.repeat(64);
const row = { imageId, groupId, assetId: 'CHAR-001-EP1', assetName: '小明（校服）', assetType: 'characters',
  currentImageId: `img-${'c'.repeat(64)}`, purpose: 'turnaround', purposeTitle: '三视图', revisionNumber: 2,
  createdAt: '2026-09-08T01:00:00.000Z', parentImageId: `img-${'d'.repeat(64)}`, parentDeleted: true,
  integrityStatus: 'available', lineageStatus: 'ok' };

test('review adapter and HTTP route preserve filters, group identity, numbering and single-delete scope', async () => {
  const calls = [];
  const secondRow = { ...row, imageId: `img-${'f'.repeat(64)}` };
  const handler = createGalleryApiRouteHandler(http);
  const galleryService = {
    listRevisionHistory: async (input) => {
      calls.push(input);
      const offset = Number(input.offset ?? 0);
      return {
        version: 2,
        projectId: 'p',
        generation,
        items: [offset === 0 ? row : secondRow],
        page: { offset, limit: 1, total: 2, nextOffset: offset === 0 ? 1 : null }
      };
    },
    deleteImages: async (input) => { calls.push(input); return { version: 1, deletedCount: 1, scope: input.scope }; }
  };
  const adapter = new GalleryAdapter({ fetchImpl: async (url, init) => {
    const request = Readable.from(init.body ? [Buffer.from(init.body)] : []);
    request.method = init.method; request.headers = init.headers; request.url = url;
    let status; let payload;
    await handler(request, { writeHead(value) { status = value; }, end(value) { payload = JSON.parse(value); } }, new URL(url, 'http://localhost').pathname, { galleryService });
    return { ok: status < 400, json: async () => payload };
  } });
  const history = await adapter.listRevisionHistory({ projectId: 'p', types: ['characters'], query: '小明', limit: 1, offset: 0 });
  assert.deepEqual(calls[0], { projectId: 'p', types: ['characters'], query: '小明', limit: '1', offset: '0' });
  assert.deepEqual(history.items, [row]);
  const next = await adapter.listRevisionHistory({
    projectId: 'p', types: ['characters'], query: '小明', limit: 1, offset: 1,
    expectedGeneration: history.generation
  });
  assert.deepEqual(calls[1], {
    projectId: 'p', types: ['characters'], query: '小明', limit: '1', offset: '1',
    expectedGeneration: generation
  });
  assert.deepEqual(next.items, [secondRow]);
  await adapter.deleteGalleryImages({ projectId: 'p', imageId, scope: 'single' });
  assert.deepEqual(calls[2], { projectId: 'p', imageId, scope: 'single' });
});

test('review adapter rejects a crossed project or unsafe version identity', async () => {
  for (const [projectId, item] of [['other', row], ['p', { ...row, imageId: '../outside' }], ['p', { ...row, revisionNumber: -1 }]]) {
    const adapter = new GalleryAdapter({ fetchImpl: async () => ({ ok: true, json: async () => ({ ok: true, data: {
      version: 2,
      projectId,
      generation,
      items: [item],
      page: { offset: 0, limit: 48, total: 1, nextOffset: null }
    } }) }) });
    await assert.rejects(adapter.listRevisionHistory({ projectId: 'p' }));
  }
});

test('revision history pages reject insert, delete, and current changes across generations', () => {
  const receipts = Array.from({ length: 101 }, (_, index) => ({
    ...row,
    imageId: `img-${index.toString(16).padStart(64, '0')}`,
    groupId: `grp-${index.toString(16).padStart(64, '0')}`,
    assetId: `CHAR-${String(index + 1).padStart(3, '0')}-EP1`,
    assetName: `角色 ${String(index + 1).padStart(3, '0')}`,
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
  }));
  const currentByGroup = Object.fromEntries(receipts.map((item, index) => [
    item.groupId,
    `img-${(index + 1000).toString(16).padStart(64, '0')}`
  ]));
  const input = {
    projectId: 'p', selectedTypes: null, search: '',
    page: { limit: 100, offset: 0 },
    index: { receipts, currentByGroup }
  };
  const first = buildGalleryRevisionHistoryPage(input);
  assert.equal(first.page.total, 101);
  assert.equal(first.page.nextOffset, 100);
  const last = buildGalleryRevisionHistoryPage({
    ...input,
    page: { limit: 100, offset: 100 },
    expectedGeneration: first.generation
  });
  assert.equal(last.items.length, 1);
  assert.equal(last.page.nextOffset, null);

  assert.throws(() => buildGalleryRevisionHistoryPage({
    ...input,
    page: { limit: 100, offset: 100 }
  }), { code: 'INVALID_GALLERY_PAGE' });
  for (const index of [
    { ...input.index, receipts: [...receipts, { ...receipts[0], imageId: `img-${'a'.repeat(64)}` }] },
    { ...input.index, receipts: receipts.slice(1) },
    { ...input.index, currentByGroup: { ...currentByGroup, [receipts[0].groupId]: receipts[0].imageId } }
  ]) {
    assert.throws(() => buildGalleryRevisionHistoryPage({
      ...input,
      index,
      page: { limit: 100, offset: 100 },
      expectedGeneration: first.generation
    }), { code: 'GALLERY_REVISION_HISTORY_CHANGED' });
  }
});
