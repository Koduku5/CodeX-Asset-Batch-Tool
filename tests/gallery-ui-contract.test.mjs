import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const source = (path) => readFile(new URL(`../${path}`, import.meta.url), 'utf8');

test('gallery UI uses server pages, thumbnails, and generation-bound version history', async () => {
  const [hook, dialog, lightbox, grid] = await Promise.all([
    source('src/ui/features/gallery/use-gallery.ts'),
    source('src/ui/features/gallery/gallery-dialog.tsx'),
    source('src/ui/features/gallery/gallery-lightbox.tsx'),
    source('src/ui/features/gallery/gallery-grid.tsx')
  ]);
  assert.match(hook, /adapter\.listPage/u);
  assert.match(hook, /forceRefresh: true/u);
  assert.match(hook, /loadPage\(\{ append: true, offset: nextOffset \}\)/u);
  assert.match(hook, /adapter\.listVersions/u);
  assert.match(hook, /expectedGeneration/u);
  assert.match(hook, /GALLERY_PAGE_CHANGED/u);
  assert.match(hook, /assetGenerationRef\.current = null/u);
  assert.match(hook, /loaded\.generation !== base\.versionGeneration/u);
  assert.match(hook, /GALLERY_VERSION_PAGE_CHANGED/u);
  assert.match(hook, /loadAssetVersions\(assetId, 0\)/u);
  assert.match(hook, /activeProjectId\.current !== requestProjectId/u);
  assert.match(dialog, /adapter\.thumbnailUrl/u);
  assert.match(dialog, /previousTerminalFingerprint = React\.useRef<string \| null>\(null\)/u);
  assert.match(lightbox, /loadMoreVersions/u);
  assert.match(lightbox, /detail\?\.revisionInstruction/u);
  assert.doesNotMatch(lightbox, /selectedVersion\.revisionInstruction/u);
  assert.match(lightbox, /已加载 \{versions\.length\}/u);
  assert.match(grid, /asset\.versionCount/u);
});

test('revision watcher auto-dispatches only queued batches and renders at most twenty records', async () => {
  const [watcher, batches] = await Promise.all([
    source('src/ui/features/gallery/use-gallery-revision-batches.ts'),
    source('src/ui/features/gallery/gallery-revision-batches.tsx')
  ]);
  assert.match(watcher, /batch\.status === "queued" && batch\.canDispatch/u);
  assert.doesNotMatch(watcher, /batch\.status === "active" && batch\.canRedispatch/u);
  assert.match(watcher, /activeProjectId\.current === requestProjectId/u);
  assert.match(batches, /batches\.slice\(0, 20\)/u);
  assert.match(batches, /恢复派发/u);
});
