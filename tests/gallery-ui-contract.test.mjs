import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const source = (path) => readFile(new URL(`../${path}`, import.meta.url), 'utf8');

test('gallery UI uses server pages, explicit primary image groups, thumbnails, and generation-bound version history', async () => {
  const [hook, browse, browser, assetPages, versionPages, imageGroups, imageDetails, dialog, interactionSession, lightbox, imageActions, grid, derivationDrawer, toolRail, toolbar, segmentedFilter, requestIds] = await Promise.all([
    source('src/ui/features/gallery/use-gallery.ts'),
    source('src/ui/features/gallery/use-gallery-browse.ts'),
    source('src/ui/features/gallery/gallery-style-browser.tsx'),
    source('src/ui/features/gallery/use-gallery-asset-pages.ts'),
    source('src/ui/features/gallery/use-gallery-version-pages.ts'),
    source('src/ui/features/gallery/use-gallery-image-groups.ts'),
    source('src/ui/features/gallery/use-gallery-image-details.ts'),
    source('src/ui/features/gallery/gallery-dialog.tsx'),
    source('src/ui/features/gallery/gallery-interaction-session.mjs'),
    source('src/ui/features/gallery/gallery-lightbox.tsx'),
    source('src/ui/features/gallery/gallery-image-actions.tsx'),
    source('src/ui/features/gallery/gallery-grid.tsx'),
    source('src/ui/features/gallery/gallery-derivation-drawer.tsx'),
    source('src/ui/features/gallery/gallery-tool-rail.tsx'),
    source('src/ui/features/gallery/gallery-toolbar.tsx'),
    source('src/ui/components/ui/segmented-filter.tsx'),
    source('src/ui/services/gallery-request-id.mjs')
  ]);
  assert.match(hook, /useGalleryAssetPages/u);
  assert.match(browse, /adapter\.listBrowsePage/u);
  assert.match(browse, /adapter\.rebuildBrowseProjection/u);
  assert.match(browse, /const invalidate = React\.useCallback\(\(\) => load\(\)/u);
  assert.match(browse, /expectedGeneration/u);
  assert.match(browse, /GALLERY_BROWSE_GENERATION_CHANGED/u);
  assert.match(browse, /commitGate\.isCurrent/u);
  assert.match(browse, /const filterKey = `\$\{view\}\\0\$\{entityId \?\? ""\}/u);
  assert.match(browse, /createGalleryRequestId\(\)/u);
  assert.match(hook, /useGalleryVersionPages/u);
  assert.match(hook, /useGalleryImageDetails/u);
  assert.doesNotMatch(hook, /adapter\.listPage|adapter\.listVersions|adapter\.getImageDetail/u);
  assert.match(assetPages, /adapter\.listPage/u);
  assert.match(assetPages, /forceRefresh: true/u);
  assert.doesNotMatch(assetPages, /loadPage\(\{ forceRefresh: firstLoad \}\)/u);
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
  assert.match(imageGroups, /adapter\.listImageGroups/u);
  assert.match(imageGroups, /adapter\.listImageGroupHistory/u);
  assert.match(imageGroups, /GALLERY_IMAGE_GROUP_HISTORY_CHANGED/u);
  assert.match(imageGroups, /activeProjectId\.current !== requestProjectId/u);
  assert.match(hook, /useGalleryImageGroups/u);
  assert.match(imageDetails, /adapter\.getImageDetail/u);
  assert.match(imageDetails, /activeProjectId\.current !== requestProjectId/u);
  assert.match(
    imageDetails,
    /consumer\?\.promise === request[\s\S]*detailRequests\.current\.delete\(imageId\)[\s\S]*consumer\.release\(\)/u
  );
  assert.match(hook, /loaded\.generation !== base\.versionGeneration/u);
  assert.match(hook, /createGalleryRequestId\(\)/u);
  assert.match(requestIds, /crypto\.getRandomValues\(new Uint8Array\(16\)\)/u);
  assert.match(hook, /await adapter\.setCurrent\(\{ projectId, imageId, requestId \}\)/u);
  assert.match(hook, /receipt\.imageId/u);
  assert.match(hook, /requestContext !== contextVersion\.current/u);
  assert.match(hook, /activeProjectId\.current !== requestProjectId/u);
  assert.match(hook, /contextVersion\.current \+= 1[\s\S]*knownAssets\.current\.clear\(\)[\s\S]*setInvalidationVersion/u);
  assert.match(hook, /current\.has\(asset\.currentImageId\)[\s\S]*next\.add\(receipt\.currentImageId\)/u);
  assert.match(assetPages, /\[invalidationVersion, open, projectId, readScope\]/u);
  assert.match(imageGroups, /\[invalidationVersion, open, projectId, readScope\]/u);
  assert.match(imageDetails, /\[invalidationVersion, open, projectId\]/u);
  assert.match(dialog, /adapter\.thumbnailUrl/u);
  assert.doesNotMatch(dialog, /style\.assetId\s*\?\?\s*style\.imageAssetId/u);
  assert.match(dialog, /imageFamilyId: imageAssetId/u);
  assert.match(dialog, /translateGalleryStyleIdentity/u);
  assert.match(dialog, /prepare: \(style\) => gallery\.ensureAsset\([\s\S]*translateGalleryStyleIdentity\(style\)\.imageFamilyId/u);
  assert.match(dialog, /visibleStyles\.find\(\(style\) => style\.imageAssetId === lightboxSurface\?\.assetId\)/u);
  assert.match(dialog, /autoLoad: false/u);
  assert.match(dialog, /enabled: true/u);
  assert.match(dialog, /view: organized && !browseEntityId \? "entities" : "styles"/u);
  assert.match(dialog, /entityId: organized \? browseEntityId : null/u);
  assert.match(dialog, /const organized = interaction\.browse\.organized/u);
  assert.match(dialog, /const browseEntityId = interaction\.browse\.entityId/u);
  assert.match(dialog, /type: "reset-browse-entity"/u);
  assert.doesNotMatch(dialog, /setBrowseEntityId|\[organized, setOrganized\]/u);
  assert.match(dialog, /hasMore=\{browse\.hasMore\}/u);
  assert.match(dialog, /useGalleryRefreshSession/u);
  assert.match(interactionSession, /export function useGalleryRefreshSession/u);
  assert.match(interactionSession, /previousTerminalRevisionFingerprint/u);
  assert.match(dialog, /invalidateDetails: gallery\.invalidateMutationState/u);
  assert.match(dialog, /refreshSession\.run\("images-produced"\)/u);
  assert.match(dialog, /refreshSession\.run\("derivation-batch-created"\)/u);
  assert.match(dialog, /refreshSession\.run\("revision-batch-created"\)/u);
  assert.doesNotMatch(dialog, /Promise\.all\(\[browse\.invalidate/u);
  assert.doesNotMatch(dialog, /Promise\.all\(\[refreshAfterProducedMutation\(\), revisions\.refresh\(\)\]\)/u);
  assert.match(interactionSession, /details\.assetIds[\s\S]*dependencies\.ensureAsset\(assetId\)/u);
  assert.doesNotMatch(dialog, /useGalleryStyles|projectGalleryStyles|pageStyles|lightweightFlatBrowse/u);
  assert.match(browser, /style\.entityStyleCount \?\? group\.length/u);
  assert.match(browser, /style\.imageAssetId \?\? ""/u);
  assert.match(browser, /style\.galleryStyleId/u);
  assert.match(browser, /onEntityChange\(next\)/u);
  assert.match(dialog, /refreshSession\.run\("revision-snapshot-observed"/u);
  assert.doesNotMatch(dialog, /previousTerminalFingerprint|galleryTerminalRevisionFingerprint/u);
  assert.match(lightbox, /loadMoreImageGroupHistory/u);
  assert.match(lightbox, /刷新历史/u);
  assert.match(lightbox, /detail\?\.revisionInstruction/u);
  assert.doesNotMatch(lightbox, /selectedVersion\.revisionInstruction/u);
  assert.match(lightbox, /primaryGroup\.currentVersionId/u);
  assert.doesNotMatch(lightbox, /group\.id === "primary"/u);
  assert.doesNotMatch(lightbox, /Date\.parse\(right\.createdAt\) - Date\.parse\(left\.createdAt\)/u);
  assert.match(lightbox, /view === "group"/u);
  assert.match(lightbox, /<DialogDescription className="sr-only">选择要查看的图片/u);
  assert.match(lightbox, /setView\("detail"\)/u);
  assert.doesNotMatch(lightbox, />\{group\.label\}<|个\{activeGroup\.label\}版本|所属分组/u);
  assert.doesNotMatch(lightbox, /图片用途分组/u);
  assert.match(lightbox, /大图与历史版本/u);
  assert.match(lightbox, /上一版本/u);
  assert.match(lightbox, /下一版本/u);
  assert.match(lightbox, /返修这张/u);
  assert.match(lightbox, /md:grid-cols-\[minmax\(0,1fr\)_19rem\]/u);
  assert.match(lightbox, /md:border-t-0 md:border-l/u);
  assert.match(lightbox, /selectedVersion\.outputPurpose === "primary"/u);
  assert.match(lightbox, /translateGalleryImageIdentity/u);
  assert.doesNotMatch(lightbox, /asset\.assetId\.startsWith\("style-"\)/u);
  assert.doesNotMatch(imageActions, /startsWith\("(?:style|external)-"\)/u);
  assert.doesNotMatch(lightbox, /生成角色三视图/u);
  assert.match(dialog, /GalleryDerivationDrawer/u);
  assert.match(dialog, /GalleryToolRail/u);
  assert.match(toolbar, /SegmentedFilter[\s\S]*ariaLabel="按资产类型筛选"/u);
  assert.match(toolbar, /全部[\s\S]*GALLERY_ASSET_TYPES/u);
  assert.match(toolbar, /next === "all" \? showAllTypes\(\) : showOnlyType\(next\)/u);
  assert.doesNotMatch(toolbar, /全选已显示|gallery-select-visible|Checkbox/u);
  assert.doesNotMatch(toolbar, /border-b bg-muted\/10/u);
  assert.match(dialog, /actions=\{\([\s\S]*导入图片/u);
  assert.match(dialog, /studio-control-theme/u);
  assert.doesNotMatch(dialog, /<Trash2[\s\S]*回收站/u);
  assert.match(dialog, /<DialogHeader className="sr-only">[\s\S]*<DialogTitle>项目图库/u);
  assert.match(segmentedFilter, /role="tablist"[\s\S]*role="tab"/u);
  assert.match(segmentedFilter, /ArrowLeft[\s\S]*ArrowRight[\s\S]*Home[\s\S]*End/u);
  assert.doesNotMatch(dialog, /<GalleryRevisionBatches/u);
  assert.match(toolRail, /展开图库衍生功能/u);
  assert.match(derivationDrawer, /adapter\.listDerivationPresets/u);
  assert.match(derivationDrawer, /adapter\.createDerivation/u);
  assert.match(derivationDrawer, /adapter\.createDerivationBatch/u);
  assert.match(derivationDrawer, /inert=\{!open\}/u);
  assert.match(derivationDrawer, /aria-label="[^"]*衍生生成抽屉"/u);
  assert.doesNotMatch(derivationDrawer, /兼容资产缩略图列表|图库已选|<article key=\{asset\.assetId\}/u);
  assert.doesNotMatch(derivationDrawer, /TURNAROUND_PRESET_ID|character-turnaround/u);
  assert.match(derivationDrawer, /图库衍生生成抽屉/u);
  assert.match(dialog, /GalleryDerivationBatches/u);
  assert.match(grid, /asset\.derivationMembers/u);
  assert.match(grid, /member\.outputPurpose === "turnaround"/u);
  assert.match(grid, /turnaround && \(/u);
  assert.doesNotMatch(grid, /尚未生成三视图/u);
  assert.match(grid, /gridTemplateColumns/u);
  assert.match(grid, /THUMBNAIL_HEIGHT_REM/u);
  assert.match(grid, /flex flex-wrap items-start/u);
  assert.match(grid, /h-40/u);
  assert.match(grid, /onOpen=\{\(\) => onOpen\(asset\.assetId\)\}/u);
  assert.doesNotMatch(grid, /onOpen\(primary\.imageId\)|onOpen\(turnaround\.imageId\)/u);
  assert.match(grid, /object-contain/u);
  assert.match(grid, /key=\{primary\.imageId\}/u);
  assert.match(grid, /key=\{turnaround\.imageId\}/u);
  assert.doesNotMatch(grid, /setLoaded\(false\)[\s\S]*\[version\.imageId\]/u);
  assert.doesNotMatch(grid, /blur-xl|opacity-25/u);
  assert.doesNotMatch(grid, />主图<|>三视图<|>新</u);
  assert.doesNotMatch(grid, /overflow-x-auto|编组成员/u);
  assert.match(dialog, /<DialogDescription className="sr-only">/u);
  assert.match(hook, /for \(const member of base\.derivationMembers\)/u);
  assert.match(hook, /updateGallerySelection/u);
  assert.doesNotMatch(hook, /next\.size >= 50|最多选择 50 张/u);
});

test('revision watcher observes server-owned background work without UI dispatch fallbacks', async () => {
  const [watcher, dialog, launcher, adapter, revisionDialog, derivationDrawer] = await Promise.all([
    source('src/ui/features/gallery/use-gallery-revision-batches.ts'),
    source('src/ui/features/gallery/gallery-dialog.tsx'),
    source('src/ui/features/gallery/gallery-launcher.tsx'),
    source('src/ui/services/gallery-revision-adapter.mjs'),
    source('src/ui/features/gallery/gallery-revision-dialog.tsx'),
    source('src/ui/features/gallery/gallery-derivation-drawer.tsx')
  ]);
  assert.doesNotMatch(watcher, /dispatchBatch|prepareRevision|redispatchRevision|recoverRevision/u);
  assert.doesNotMatch(adapter, /prepareGalleryImageRevision|clipboard-fallback|redispatchRevision|recoverRevision/u);
  assert.match(watcher, /activeProjectId\.current === requestProjectId/u);
  assert.match(watcher, /completed_with_failures[\s\S]*batch\.runtimeStatus/u);
  assert.match(watcher, /if \(!open && !hasActiveBatches && !error\) return/u);
  assert.match(watcher, /\[error, hasActiveBatches, open, projectId, refresh\]/u);
  assert.match(watcher, /if \(projectId\) void refresh\(\)/u);
  assert.match(watcher, /refreshInFlight\.current/u);
  assert.match(watcher, /if \(stopped \|\| polling \|\| timer !== null\) return/u);
  assert.match(watcher, /document\.visibilityState === "visible"\) void poll\(\)/u);
  assert.match(launcher, /void revisions\.refresh\(\)[\s\S]{0,80}setOpen\(true\)/u);
  assert.doesNotMatch(dialog, /manual_handoff|重新派发|recoverBatch/u);
  assert.match(dialog, /GalleryBatchProgress/u);
  assert.doesNotMatch(dialog, /\.slice\(0, 8\)/u);
  assert.match(revisionDialog, /submitInFlight\.current/u);
  assert.match(revisionDialog, /sourceImageFingerprint/u);
  assert.match(revisionDialog, /requestId: submitRequestId\.current/u);
  assert.match(derivationDrawer, /currentIds\.map/u);
  assert.match(derivationDrawer, /requestId: retry\.current\.id/u);
  assert.doesNotMatch(dialog, /<GalleryRevisionBatches/u);
});

test('gallery adapter keeps transport separate from response DTO validation', async () => {
  const [adapter, contracts, dto] = await Promise.all([
    source('src/ui/services/gallery-adapter.mjs'),
    source('src/ui/services/gallery-adapter-contracts.mjs'),
    source('src/ui/services/gallery-adapter-dto.mjs')
  ]);
  assert.match(adapter, /from '\.\/gallery-adapter-contracts\.mjs'/u);
  assert.match(contracts, /createGalleryDtoValidators/u);
  assert.doesNotMatch(adapter, /const validateVersion =|const validateAsset =/u);
  assert.match(dto, /const validateVersion =/u);
  assert.match(dto, /const validateAsset =/u);
  assert.match(dto, /createGalleryPageValidators/u);
});

test('gallery import UI always exposes external imports and pages all formal asset categories', async () => {
  const [dialog, binding, galleryDialog, interactionSession] = await Promise.all([
    source('src/ui/features/gallery/gallery-import-dialog.tsx'),
    source('src/ui/features/gallery/gallery-binding-dialog.tsx'),
    source('src/ui/features/gallery/gallery-dialog.tsx'),
    source('src/ui/features/gallery/gallery-interaction-session.mjs')
  ]);
  assert.match(dialog, /导入为外部资产/u);
  assert.match(dialog, /绑定项目资产/u);
  assert.match(dialog, /GALLERY_ASSET_TYPES\.filter/u);
  assert.match(dialog, /assetType: targetType === "all" \? null : targetType/u);
  assert.match(dialog, /setNextTargetOffset\(result\.page\.nextOffset\)/u);
  assert.match(dialog, /加载更多绑定资产/u);
  assert.match(dialog, /expectedGeneration: targetGeneration/u);
  assert.match(dialog, /GALLERY_IMPORT_TARGETS_CHANGED/u);
  assert.match(dialog, /GALLERY_ASSET_LABELS\[target\.assetType\]/u);
  assert.match(dialog, /继续衍生生成/u);
  assert.match(dialog, /onOpenAutoFocus=\{rememberFocus\}/u);
  assert.match(dialog, /onCloseAutoFocus=\{restoreFocus\}/u);
  assert.match(dialog, /target\?\.isConnected[\s\S]*target\.focus\(\)/u);
  assert.match(galleryDialog, /onContinueDerivation/u);
  assert.match(galleryDialog, /refreshSession\.run\("images-imported"/u);
  assert.match(galleryDialog, /refreshSession\.run\("continue-imported-derivation"/u);
  assert.doesNotMatch(galleryDialog, /gallery\.showOnlyType\("external"\)[\s\S]*gallery\.selectImages/u);
  assert.match(interactionSession, /type: 'wait-for-imported-selection'/u);
  assert.match(binding, /adapter\.listBrowsePage/u);
  assert.match(binding, /types: \["external"\]/u);
  assert.match(binding, /expectedGeneration: generation/u);
  assert.match(binding, /加载更多候选/u);
  assert.doesNotMatch(binding, /adapter\.listPage/u);
  assert.doesNotMatch(binding, /asset\.assetId\s*\?\?\s*asset\.imageAssetId/u);
  assert.match(binding, /externalAssetId = external\.imageAssetId/u);
});

test('gallery floating navigation keeps dialog semantics without redundant header actions', async () => {
  const [dialog, trash] = await Promise.all([
    source('src/ui/features/gallery/gallery-dialog.tsx'),
    source('src/ui/features/gallery/gallery-trash-drawer.tsx')
  ]);
  assert.match(dialog, /showCloseButton=\{false\}/u);
  assert.match(dialog, /<DialogHeader className="sr-only">[\s\S]*<GalleryToolbar/u);
  assert.match(dialog, /actions=\{\([\s\S]*导入图片/u);
  assert.doesNotMatch(dialog, /trashTriggerRef|trashCount|<Trash2/u);
  assert.match(dialog, /<DialogClose asChild>[\s\S]*aria-label="关闭项目图库"/u);
  assert.doesNotMatch(dialog, /absolute[^\n]*关闭项目图库/u);
  assert.match(trash, /<Dialog open=\{open\} onOpenChange=\{onOpenChange\}>/u);
  assert.match(trash, /onCloseAutoFocus/u);
  assert.match(trash, /returnFocusRef\.current\.focus\(\)/u);
  assert.match(trash, /flex flex-col items-stretch[\s\S]*sm:flex-row/u);
  assert.match(trash, /flex flex-wrap gap-2 sm:justify-end/u);
  assert.doesNotMatch(trash, /role="dialog"/u);
});

test('gallery keeps a healthy snapshot visible while polling real maintenance phases', async () => {
  const [browse, toolbar, dialog] = await Promise.all([
    source('src/ui/features/gallery/use-gallery-browse.ts'),
    source('src/ui/features/gallery/gallery-toolbar.tsx'),
    source('src/ui/features/gallery/gallery-dialog.tsx')
  ]);
  assert.match(browse, /getBrowseMaintenanceStatus/u);
  assert.match(browse, /sync\?\.status !== "syncing"/u);
  assert.match(browse, /setInterval\(\(\) => void poll\(\), 150\)/u);
  assert.match(toolbar, /校准图库数据/u);
  assert.match(toolbar, /发布浏览索引/u);
  assert.match(toolbar, /仍显示上次结果/u);
  assert.match(dialog, /sync=\{browse\.sync\}/u);
  assert.match(dialog, /maintenance=\{browse\.maintenance\}/u);
});

test('focused gallery callers declare only the adapter operations they use', async () => {
  const callers = await Promise.all([
    'gallery-binding-dialog.tsx',
    'gallery-derivation-batches.tsx',
    'gallery-derivation-drawer.tsx',
    'gallery-import-dialog.tsx',
    'gallery-revision-dialog.tsx',
    'gallery-revision-review.tsx',
    'gallery-trash-drawer.tsx',
    'use-gallery-asset-pages.ts',
    'use-gallery-browse.ts',
    'use-gallery-image-details.ts',
    'use-gallery-image-groups.ts',
    'use-gallery-revision-batches.ts',
    'use-gallery-version-pages.ts',
    'use-gallery.ts',
  ].map((file) => source(`src/ui/features/gallery/${file}`)));
  callers.push(await source('src/ui/features/workbench/use-workbench-asset-completion.ts'));
  for (const caller of callers) {
    assert.doesNotMatch(caller, /adapter:\s*GalleryAdapterLike/u);
    assert.match(caller, /adapter:\s*Pick<GalleryAdapterLike,/u);
  }
});
