import assert from 'node:assert/strict';
import test from 'node:test';

import {
  MAX_IMAGE_REVISION_BATCH_ITEMS,
  MAX_IMAGE_REVISION_QUEUE_ITEMS
} from '../engine/scripts/lib/image-revision/constants.mjs';
import { normalizeImageIds } from '../src/server/gallery/service-contracts.mjs';
import { MAX_GALLERY_IMAGE_BATCH_ITEMS } from '../src/shared/gallery-batch-contract.mjs';
import { GalleryAdapter } from '../src/ui/services/gallery-adapter.mjs';
import {
  GalleryRevisionServiceError,
  requireImageIds
} from '../src/server/gallery-revision/contracts.mjs';

const imageIds = (count, offset = 0) => Array.from(
  { length: count },
  (_, index) => `img-${(index + offset).toString(16).padStart(64, '0')}`
);

test('gallery revision accepts a selection larger than one UI page and the old fifty-item cap', () => {
  const selectedImageIds = imageIds(120);

  assert.deepEqual(requireImageIds(selectedImageIds), selectedImageIds);
  assert.deepEqual(normalizeImageIds(selectedImageIds), selectedImageIds);
  assert.equal(MAX_GALLERY_IMAGE_BATCH_ITEMS, MAX_IMAGE_REVISION_BATCH_ITEMS);
  assert.equal(MAX_IMAGE_REVISION_BATCH_ITEMS, MAX_IMAGE_REVISION_QUEUE_ITEMS);
});

test('gallery revision still rejects a selection beyond the durable queue capacity', () => {
  const imageIds = Array.from(
    { length: MAX_IMAGE_REVISION_BATCH_ITEMS + 1 },
    (_, index) => `selected-image-${index}`
  );

  assert.throws(
    () => requireImageIds(imageIds),
    (error) => error instanceof GalleryRevisionServiceError
      && error.code === 'INVALID_GALLERY_SELECTION'
  );
});

test('gallery adapter submits every selected image beyond the old fifty-item cap', async () => {
  const sourceImageIds = imageIds(120);
  const childImageIds = imageIds(120, 1_000);
  const requests = [];
  const adapter = new GalleryAdapter({
    fetchImpl: async (url, init) => {
      requests.push({ url, body: JSON.parse(init.body) });
      const derivation = url.endsWith('/derivations');
      return {
        ok: true,
        async json() {
          return { ok: true, data: derivation ? {
            version: 2,
            projectId: 'project-a',
            batchId: `rev-batch-${'a'.repeat(32)}`,
            status: 'queued',
            imageIds: childImageIds,
            preset: {
              id: 'character-turnaround',
              version: 1,
              title: '角色三视图',
              assetType: 'characters',
              sourcePurpose: 'primary',
              outputPurpose: 'turnaround',
              description: '固定三视图预设'
            },
            sourceImageIds,
            targets: sourceImageIds.map((sourceImageId, index) => ({
              sourceImageId,
              imageId: childImageIds[index],
              groupId: `grp-${index.toString(16).padStart(64, '0')}`,
              purpose: 'turnaround'
            }))
          } : {
            version: 1,
            projectId: 'project-a',
            batchId: `rev-batch-${'b'.repeat(32)}`,
            status: 'queued',
            imageIds: childImageIds
          } };
        }
      };
    }
  });

  const derivation = await adapter.createDerivation({
    projectId: 'project-a',
    imageIds: sourceImageIds,
    presetId: 'character-turnaround',
    requestId: 'c'.repeat(32)
  });
  const revision = await adapter.createRevision({
    projectId: 'project-a',
    imageIds: sourceImageIds,
    instruction: '保持身份，只修正指定细节',
    requestId: 'd'.repeat(32)
  });

  assert.equal(derivation.sourceImageIds.length, 120);
  assert.equal(revision.imageIds.length, 120);
  assert.deepEqual(requests.map(({ body }) => body.imageIds), [sourceImageIds, sourceImageIds]);
});
