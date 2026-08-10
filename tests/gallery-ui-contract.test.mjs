import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const source = (path) => readFile(new URL(`../${path}`, import.meta.url), 'utf8');

test('gallery UI uses server pages, thumbnails, and generation-bound version history', async () => {
  const [hook, assetPages, versionPages, imageDetails, dialog, lightbox, grid] = await Promise.all([
    source('src/ui/features/gallery/use-gallery.ts'),
    source('src/ui/features/gallery/use-gallery-asset-pages.ts'),
    source('src/ui/features/gallery/use-gallery-version-pages.ts'),
    source('src/ui/features/gallery/use-gallery-image-details.ts'),
    source('src/ui/features/gallery/gallery-dialog.tsx'),
    source('src/ui/features/gallery/gallery-lightbox.tsx'),
    source('src/ui/features/gallery/gallery-grid.tsx')
  ]);
  assert.match(hook, /useGalleryAssetPages/u);
  assert.match(hook, /useGalleryVersionPages/u);
  assert.match(hook, /useGalleryImageDetails/u);
  assert.doesNotMatch(hook, /adapter\.listPage|adapter\.listVersions|adapter\.getImageDetail/u);
  assert.match(assetPages, /adapter\.listPage/u);
  assert.match(assetPages, /forceRefresh: true/u);
  assert.match(assetPages, /loadPage\(\{ append: true, offset: nextOffset \}\)/u);
  assert.match(assetPages, /expectedGeneration/u);
  assert.match(assetPages, /GALLERY_PAGE_CHANGED/u);
  assert.match(assetPages, /assetGenerationRef\.current = null/u);
  assert.match(assetPages, /activeProjectId\.current !== requestProjectId/u);
  assert.match(versionPages, /adapter\.listVersions/u);
  assert.match(versionPages, /expectedGeneration/u);
  assert.match(versionPages, /GALLERY_VERSION_PAGE_CHANGED/u);
  assert.match(versionPages, /loadAssetVersions\(assetId, 0\)/u);
  assert.match(versionPages, /activeProjectId\.current !== requestProjectId/u);
  assert.match(imageDetails, /adapter\.getImageDetail/u);
  assert.match(imageDetails, /activeProjectId\.current !== requestProjectId/u);
  assert.match(
    imageDetails,
    /detailRequests\.current\.get\(imageId\) === request[\s\S]*detailRequests\.current\.delete\(imageId\)/u
  );
  assert.match(hook, /loaded\.generation !== base\.versionGeneration/u);
  assert.match(hook, /await adapter\.setCurrent/u);
  assert.match(hook, /requestContext !== contextVersion\.current/u);
  assert.match(hook, /activeProjectId\.current !== requestProjectId/u);
  assert.match(dialog, /adapter\.thumbnailUrl/u);
  assert.match(dialog, /previousTerminalFingerprint = React\.useRef<string \| null>\(null\)/u);
  assert.match(lightbox, /loadMoreVersions/u);
  assert.match(lightbox, /detail\?\.revisionInstruction/u);
  assert.doesNotMatch(lightbox, /selectedVersion\.revisionInstruction/u);
  assert.match(lightbox, /已加载 \{versions\.length\}/u);
  assert.match(grid, /asset\.versionCount/u);
});

test('revision watcher suspends closed idle polling, auto-dispatches queued batches, and bounds rendering', async () => {
  const [watcher, batches, dialog] = await Promise.all([
    source('src/ui/features/gallery/use-gallery-revision-batches.ts'),
    source('src/ui/features/gallery/gallery-revision-batches.tsx'),
    source('src/ui/features/gallery/gallery-dialog.tsx')
  ]);
  assert.match(watcher, /batch\.status === "queued" && batch\.canDispatch/u);
  assert.doesNotMatch(watcher, /batch\.status === "active" && batch\.canRedispatch/u);
  assert.match(watcher, /activeProjectId\.current === requestProjectId/u);
  assert.match(watcher, /batch\.status === "review" \|\| batch\.status === "failed"/u);
  assert.match(watcher, /if \(!open && !hasActive && !error\) return/u);
  assert.match(watcher, /\[batches, error, open, projectId, refresh\]/u);
  assert.match(watcher, /if \(projectId\) void refresh\(\)/u);
  assert.match(dialog, /void revisions\.refresh\(\)[\s\S]{0,80}setOpen\(true\)/u);
  assert.match(batches, /batches\.slice\(0, 20\)/u);
  assert.match(batches, /恢复派发/u);
});

test('gallery adapter keeps transport separate from response DTO validation', async () => {
  const [adapter, dto] = await Promise.all([
    source('src/ui/services/gallery-adapter.mjs'),
    source('src/ui/services/gallery-adapter-dto.mjs')
  ]);
  assert.match(adapter, /createGalleryDtoValidators/u);
  assert.doesNotMatch(adapter, /const validateVersion =|const validateAsset =/u);
  assert.match(dto, /const validateVersion =/u);
  assert.match(dto, /const validateAsset =/u);
  assert.match(dto, /createGalleryPageValidators/u);
});
