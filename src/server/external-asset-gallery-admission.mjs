import { galleryPaths } from './gallery/gallery-index.mjs';
import { listSafeFiles } from './gallery/persistence.mjs';

export const EXTERNAL_ASSET_IMPORT_GALLERY_NOT_EMPTY_MESSAGE =
  '图库已有图片，不能导入外部资产表；请新建项目';

export const assertGalleryEmptyForExternalAssetImport = async ({ projectRoot, fail }) => {
  const receiptFiles = await listSafeFiles(
    projectRoot,
    galleryPaths(projectRoot).receipts,
    { optional: true }
  );
  if (receiptFiles.some((file) => file.name.endsWith('.json'))) {
    fail(
      'EXTERNAL_ASSET_IMPORT_GALLERY_NOT_EMPTY',
      EXTERNAL_ASSET_IMPORT_GALLERY_NOT_EMPTY_MESSAGE,
      { status: 409 }
    );
  }
};
