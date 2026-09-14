import assert from 'node:assert/strict';
import test from 'node:test';

import {
  prepareAndCommitGallerySelection,
  updateGallerySelection,
} from '../src/ui/features/gallery/gallery-selection.mjs';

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

test('range selection prepares in parallel and commits exactly once', async () => {
  const releases = [];
  const started = [];
  const commits = [];
  const running = prepareAndCommitGallerySelection({
    items: ['a', 'b', 'c'],
    checked: true,
    prepare: (item) => {
      started.push(item);
      return new Promise((resolve) => releases.push(resolve));
    },
    imageId: (item) => `image-${item}`,
    commit: (...args) => commits.push(args),
  });
  assert.deepEqual(started, ['a', 'b', 'c']);
  assert.equal(commits.length, 0);
  for (const release of releases) release();
  await running;
  assert.deepEqual(commits, [[['image-a', 'image-b', 'image-c'], true]]);
});

test('range selection failure preserves the previous selection without a partial commit', async () => {
  let commits = 0;
  await assert.rejects(prepareAndCommitGallerySelection({
    items: ['a', 'b', 'c'],
    checked: true,
    prepare: async (item) => {
      if (item === 'b') throw new Error('detail unavailable');
    },
    imageId: (item) => `image-${item}`,
    commit: () => { commits += 1; },
  }), /detail unavailable/u);
  assert.equal(commits, 0);
});
