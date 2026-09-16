import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import {
  initialProgressiveImageState,
  reduceProgressiveImageState
} from '../src/ui/features/gallery/gallery-progressive-image-state.mjs';

const imageId = `img-${'a'.repeat(64)}`;
const otherImageId = `img-${'b'.repeat(64)}`;

test('progressive image reveals preview before requesting original and retains preview on original failure', () => {
  const initial = initialProgressiveImageState(imageId);
  assert.deepEqual(initial, {
    imageId,
    stage: 'thumbnail',
    originalRequested: false,
    previewError: null,
    originalError: null
  });
  const preview = reduceProgressiveImageState(initial, { type: 'preview-ready', imageId });
  assert.equal(preview.stage, 'preview');
  assert.equal(preview.originalRequested, true);
  const failed = reduceProgressiveImageState(preview, {
    type: 'original-failed', imageId, message: '真实原图错误'
  });
  assert.equal(failed.stage, 'preview');
  assert.equal(failed.originalError, '真实原图错误');
});

test('preview failure keeps the thumbnail while still allowing a decoded original to upgrade it', () => {
  const initial = initialProgressiveImageState(imageId);
  const previewFailed = reduceProgressiveImageState(initial, {
    type: 'preview-failed', imageId, message: '真实预览错误'
  });
  assert.equal(previewFailed.stage, 'thumbnail');
  assert.equal(previewFailed.originalRequested, true);
  assert.equal(previewFailed.previewError, '真实预览错误');
  const original = reduceProgressiveImageState(previewFailed, {
    type: 'original-ready', imageId
  });
  assert.equal(original.stage, 'original');
});

test('late decode events from another image identity cannot replace the selected version', () => {
  const current = reduceProgressiveImageState(initialProgressiveImageState(imageId), {
    type: 'preview-ready', imageId
  });
  assert.equal(reduceProgressiveImageState(current, {
    type: 'original-ready', imageId: otherImageId
  }), current);
});

test('lightbox wiring defers group history and prompt detail until explicit post-paint actions', async () => {
  const [dialog, gallery, groups, lightbox, progressive] = await Promise.all([
    readFile(new URL('../src/ui/features/gallery/gallery-dialog.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../src/ui/features/gallery/use-gallery.ts', import.meta.url), 'utf8'),
    readFile(new URL('../src/ui/features/gallery/use-gallery-image-groups.ts', import.meta.url), 'utf8'),
    readFile(new URL('../src/ui/features/gallery/gallery-lightbox.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../src/ui/features/gallery/gallery-progressive-image.tsx', import.meta.url), 'utf8')
  ]);
  assert.doesNotMatch(dialog, /await gallery\.ensureAsset\(imageAssetId\)/u);
  assert.match(dialog, /type: "open-lightbox"[\s\S]{0,120}assetId: imageAssetId/u);
  assert.match(gallery, /if \(lightboxAssetId\) void loadImageGroup\(lightboxAssetId, true\)/u);
  assert.doesNotMatch(gallery, /if \(lightboxAssetId\) void loadAssetVersions/u);
  assert.doesNotMatch(groups, /Promise\.all\(list\.groups/u);
  assert.match(groups, /const list = await adapter\.listImageGroups/u);
  assert.match(groups, /const page = await adapter\.listImageGroupHistory/u);
  assert.match(lightbox, /onThumbnailReady=\{\(\) => void loadImageGroupDetail\(activeGroup\.id\)\}/u);
  assert.doesNotMatch(lightbox, /useEffect\([\s\S]{0,180}loadImageDetail/u);
  assert.match(progressive, /await image\.decode\(\)/u);
  assert.match(progressive, /state\.originalRequested && <img/u);
});
