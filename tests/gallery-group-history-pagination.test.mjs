import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { buildImageGroupHistoryPage } from '../src/server/gallery/service-read-operations.mjs';

const groupId = `grp-${'a'.repeat(64)}`;
const imageId = (label) => `img-${createHash('sha256').update(label).digest('hex')}`;
const receipt = (position) => ({
  imageId: imageId(`version-${position}`),
  groupId,
  assetId: 'CHAR-001-EP1',
  assetKey: 'characters:CHAR-001-EP1',
  assetType: 'characters',
  assetName: '小明（透明披风）',
  parentImageId: position ? imageId(`version-${position - 1}`) : null,
  createdAt: new Date(Date.UTC(2026, 8, 1, 0, position)).toISOString(),
  backend: 'builtin',
  originKind: 'generation',
  sourceName: null,
  importId: null,
  storageAssetId: 'CHAR-001-EP1',
  storageAssetType: 'characters',
  promptSource: 'exact',
  promptAvailable: true,
  storedStatus: position === 50 ? 'current' : 'pending',
  outputPurpose: 'primary',
  source: { width: 384, height: 384 },
  integrityStatus: 'available',
  lineageStatus: position ? 'ok' : 'root',
});

const page = (index, offset, expectedGeneration = null) => buildImageGroupHistoryPage({
  projectId: 'project-a',
  index,
  groupId,
  page: { limit: 24, offset },
  expectedGeneration,
});

test('image-group history pages 24 stable descending versions and rejects a mixed generation', () => {
  const receipts = Array.from({ length: 51 }, (_, index) => receipt(index));
  const index = {
    receipts,
    approvedImageIds: [],
    currentByGroup: { [groupId]: receipts[50].imageId },
  };
  const first = page(index, 0);
  const second = page(index, 24, first.generation);
  const third = page(index, 48, first.generation);
  const ids = [...first.versions, ...second.versions, ...third.versions].map((item) => item.imageId);

  assert.equal(first.page.limit, 24);
  assert.deepEqual([first.versions.length, second.versions.length, third.versions.length], [24, 24, 2]);
  assert.equal(first.page.total, 50);
  assert.deepEqual([first.page.nextOffset, second.page.nextOffset, third.page.nextOffset], [24, 48, null]);
  assert.equal(new Set(ids).size, 50);
  assert.equal(ids.includes(receipts[50].imageId), false);
  assert.deepEqual(ids, receipts.slice(0, 50).reverse().map((item) => item.imageId));

  const inserted = receipt(51);
  const changed = {
    ...index,
    receipts: [...receipts, inserted],
  };
  assert.throws(() => page(changed, 24, first.generation), {
    code: 'GALLERY_IMAGE_GROUP_HISTORY_CHANGED',
    status: 409,
  });
  assert.deepEqual(first.versions.map((item) => item.imageId), receipts.slice(26, 50).reverse().map((item) => item.imageId));
});

test('each history, revision-review, and derivation grid item plans one thumbnail and zero preview/original requests', async () => {
  const [lightbox, review, derivation, groups, dialog] = await Promise.all([
    readFile(new URL('../src/ui/features/gallery/gallery-lightbox.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../src/ui/features/gallery/gallery-revision-review.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../src/ui/features/gallery/gallery-derivation-drawer.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../src/ui/features/gallery/use-gallery-image-groups.ts', import.meta.url), 'utf8'),
    readFile(new URL('../src/ui/features/gallery/gallery-dialog.tsx', import.meta.url), 'utf8'),
  ]);
  assert.equal(lightbox.match(/thumbnailUrl\(version\.imageId\)/gu)?.length, 1);
  assert.doesNotMatch(review, /src=\{imageUrl\(item\.imageId\)\}/u);
  assert.equal(review.match(/src=\{thumbnailUrl\(item\.imageId\)\}/gu)?.length, 1);
  assert.doesNotMatch(review, /previewUrl|imageUrl/u);
  assert.equal(derivation.match(/adapter\.thumbnailUrl/gu)?.length, 1);
  assert.doesNotMatch(derivation, /previewUrl/u);
  assert.doesNotMatch(derivation, /adapter\.imageUrl/u);
  assert.match(groups, /limit: 24/u);
  assert.doesNotMatch(groups, /adapter\.getImageGroup\(/u);
  assert.match(groups, /GALLERY_IMAGE_GROUP_HISTORY_CHANGED/u);
  assert.match(groups, /version\.imageId !== currentSummary\.currentVersionId/u);
  assert.match(lightbox, /浏览期间出现了新版本，请刷新历史后继续/u);
  assert.match(dialog, /refreshAfterProducedMutation[\s\S]{0,180}markImageGroupHistoriesStale/u);
  assert.doesNotMatch(dialog, /refreshAfterProducedMutation[\s\S]{0,180}invalidateMutationState/u);
});
