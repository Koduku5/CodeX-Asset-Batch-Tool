import { galleryPaths } from './gallery/gallery-index.mjs';
import { listSafeFiles } from './gallery/persistence.mjs';

export const EXTERNAL_ASSET_IMPORT_GALLERY_NOT_EMPTY_MESSAGE =
  '图库已有图片，不能导入外部资产表；请新建项目';

export const assertGalleryEmptyForExternalAssetImport = async ({ projectRoot, fail }) => {
  const paths = galleryPaths(projectRoot);
  const evidenceFiles = await Promise.all([
    listSafeFiles(projectRoot, paths.receipts, { optional: true }),
    listSafeFiles(projectRoot, paths.trashPurges, { optional: true })
  ]);
  if (evidenceFiles.some((files) => files.some((file) => file.name.endsWith('.json')))) {
    fail(
      'EXTERNAL_ASSET_IMPORT_GALLERY_NOT_EMPTY',
      EXTERNAL_ASSET_IMPORT_GALLERY_NOT_EMPTY_MESSAGE,
      { status: 409 }
    );
  }
};
