import assert from 'node:assert/strict';
import test from 'node:test';

import { updateGallerySelection } from '../src/ui/features/gallery/gallery-selection.mjs';

test('gallery selection includes every displayed asset beyond the old fifty-item boundary', () => {
  const imageIds = Array.from({ length: 120 }, (_, index) => `image-${index}`);
  const selected = updateGallerySelection(new Set(), imageIds, true);

  assert.equal(selected.size, 120);
  assert.deepEqual([...selected], imageIds);
});

test('gallery selection removes only the requested displayed assets', () => {
  const selected = updateGallerySelection(
    new Set(['image-1', 'image-2', 'image-3']),
    ['image-1', 'image-3'],
    false
  );

  assert.deepEqual([...selected], ['image-2']);
});
