import assert from 'node:assert/strict';
import test from 'node:test';

import {
  MAX_IMAGE_REVISION_BATCH_ITEMS,
  MAX_IMAGE_REVISION_QUEUE_ITEMS
} from '../engine/scripts/lib/image-revision/constants.mjs';
import {
  GalleryRevisionServiceError,
  requireImageIds
} from '../src/server/gallery-revision/contracts.mjs';

test('gallery revision accepts a selection larger than one UI page and the old fifty-item cap', () => {
  const imageIds = Array.from({ length: 120 }, (_, index) => `selected-image-${index}`);

  assert.deepEqual(requireImageIds(imageIds), imageIds);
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
