import { GALLERY_REQUEST_ID_PATTERN } from '../../shared/gallery-batch-contract.mjs';
import {
  IMAGE_ID,
  fail,
  projectId,
  requestedId,
  validateCurrentReceipt
} from './gallery-adapter-contracts.mjs';
import {
  DELETION_ID,
  EXTERNAL_ASSET_ID,
  FORMAL_ASSET_TYPES,
  IMPORT_ID,
  validateImportTargets,
  validateMutation,
  validateTrashState
} from './gallery-import-adapter-contracts.mjs';
const NO_ABORT_SIGNAL = /** @type {AbortSignal | undefined} */ (undefined);

export const createGalleryLifecycleOperations = ({ request, resourceUrl }) => Object.freeze({
  trashImageUrl({ projectId: requestedProjectId, deletionId, imageId: requestedImageId }) {
    const id = projectId(requestedProjectId);
    const imageId = requestedId(requestedImageId, '图片编号', 'INVALID_IMAGE_ID', IMAGE_ID);
    const deletion = requestedId(deletionId, '删除操作编号', 'INVALID_GALLERY_DELETION', DELETION_ID);
    return resourceUrl(
      `/api/projects/${encodeURIComponent(id)}/gallery/trash/${encodeURIComponent(deletion)}/${encodeURIComponent(imageId)}/content`
    );
  },

  async listImportTargets({
    projectId: requestedProjectId,
    query = '',
    assetType = null,
    limit = 50,
    offset = 0,
    expectedGeneration = /** @type {string | null} */ (null),
    signal = NO_ABORT_SIGNAL
  }) {
    const id = projectId(requestedProjectId);
    if (typeof query !== 'string' || query.length > 256
      || (assetType !== null && !FORMAL_ASSET_TYPES.has(assetType))
      || !Number.isSafeInteger(limit) || limit < 1 || limit > 100
      || !Number.isSafeInteger(offset) || offset < 0
      || (expectedGeneration !== null && !/^[a-f0-9]{64}$/u.test(expectedGeneration))
      || (offset > 0 && expectedGeneration === null)) {
      fail('INVALID_GALLERY_IMPORT_TARGET_QUERY', '图库绑定目标查询无效');
    }
    const search = new URLSearchParams({
      query,
      limit: String(limit),
      offset: String(offset),
      ...(expectedGeneration ? { generation: expectedGeneration } : {}),
      ...(assetType ? { assetType } : {})
    });
    const result = await request(
      `/api/projects/${encodeURIComponent(id)}/gallery/import-targets?${search}`,
      { method: 'GET', signal },
      validateImportTargets,
      '读取图库导入目标'
    );
    if (result.projectId !== id || result.page.offset !== offset || result.page.limit !== limit
      || (expectedGeneration && result.generation !== expectedGeneration)) {
      fail('PROJECT_MISMATCH', '图库导入目标与请求不一致');
    }
    return result;
  },

  async importGalleryImage({
    projectId: requestedProjectId,
    file,
    importId,
    mode,
    targetAssetType,
    targetAssetId
  }) {
    const id = projectId(requestedProjectId);
    if (!(file instanceof Blob) || typeof file.name !== 'string' || !file.name
      || typeof importId !== 'string' || !IMPORT_ID.test(importId)
      || !['external', 'bound'].includes(mode)
      || (mode === 'bound' && (!FORMAL_ASSET_TYPES.has(targetAssetType)
        || typeof targetAssetId !== 'string' || !targetAssetId.trim()))) {
      fail('INVALID_GALLERY_IMPORT', '图库导入参数无效');
    }
    return request(
      `/api/projects/${encodeURIComponent(id)}/gallery/imports`,
      {
        method: 'PUT',
        headers: {
          'content-type': 'application/octet-stream',
          'x-ka-filename': encodeURIComponent(file.name),
          'x-ka-import-id': importId,
          'x-ka-import-mode': mode,
          ...(mode === 'bound' ? {
            'x-ka-target-asset-type': String(targetAssetType),
            'x-ka-target-asset-id': encodeURIComponent(targetAssetId)
          } : {})
        },
        body: file
      },
      validateMutation,
      '导入图库图片'
    );
  },

  async bindExternalAsset({
    projectId: requestedProjectId,
    externalAssetId,
    targetAssetType,
    targetAssetId
  }) {
    const id = projectId(requestedProjectId);
    if (!EXTERNAL_ASSET_ID.test(externalAssetId)
      || !FORMAL_ASSET_TYPES.has(targetAssetType)
      || typeof targetAssetId !== 'string' || !targetAssetId.trim()) {
      fail('INVALID_GALLERY_BINDING', '图库外部资产绑定参数无效');
    }
    return request(
      `/api/projects/${encodeURIComponent(id)}/gallery/external-assets/${encodeURIComponent(externalAssetId)}/binding`,
      {
        method: 'PUT',
        body: JSON.stringify({ targetAssetType, targetAssetId })
      },
      validateMutation,
      '绑定图库外部资产'
    );
  },

  async unbindExternalAsset({ projectId: requestedProjectId, externalAssetId }) {
    const id = projectId(requestedProjectId);
    if (!EXTERNAL_ASSET_ID.test(externalAssetId)) {
      fail('INVALID_GALLERY_BINDING', '图库外部资产编号无效');
    }
    return request(
      `/api/projects/${encodeURIComponent(id)}/gallery/external-assets/${encodeURIComponent(externalAssetId)}/binding`,
      { method: 'DELETE' },
      validateMutation,
      '解除图库外部资产绑定'
    );
  },

  async setCurrent({
    projectId: requestedProjectId,
    imageId: requestedImageId,
    requestId: requestedRequestId
  }) {
    const id = projectId(requestedProjectId);
    const imageId = requestedId(requestedImageId, '图片编号', 'INVALID_IMAGE_ID', IMAGE_ID);
    const requestId = requestedId(
      requestedRequestId,
      '设置当前主图请求编号',
      'INVALID_GALLERY_REQUEST_ID',
      GALLERY_REQUEST_ID_PATTERN
    );
    const receipt = await request(
      `/api/projects/${encodeURIComponent(id)}/gallery/${encodeURIComponent(imageId)}/current`,
      {
        method: 'POST',
        body: JSON.stringify({ requestId }),
        retryNetwork: true
      },
      validateCurrentReceipt,
      '设置当前版本'
    );
    if (receipt.projectId !== id || receipt.imageId !== imageId) fail('PROJECT_MISMATCH', '当前版本回执与请求不一致');
    return receipt;
  },

  async deleteGalleryImages({
    projectId: requestedProjectId,
    imageId: requestedImageId,
    scope
  }) {
    const id = projectId(requestedProjectId);
    const imageId = requestedId(requestedImageId, '图片编号', 'INVALID_IMAGE_ID', IMAGE_ID);
    if (!['single', 'branch', 'asset'].includes(scope)) fail('INVALID_GALLERY_DELETION', '图库删除范围无效');
    return request(
      `/api/projects/${encodeURIComponent(id)}/gallery/deletions`,
      { method: 'POST', body: JSON.stringify({ imageId, scope }) },
      validateMutation,
      '删除图库图片'
    );
  },

  async listTrash({ projectId: requestedProjectId, signal = NO_ABORT_SIGNAL }) {
    const id = projectId(requestedProjectId);
    const result = await request(
      `/api/projects/${encodeURIComponent(id)}/gallery/trash`,
      { method: 'GET', signal },
      validateTrashState,
      '读取图库回收站'
    );
    if (result.projectId !== id) fail('PROJECT_MISMATCH', '回收站不属于当前项目');
    return result;
  },

  async restoreTrash({ projectId: requestedProjectId, deletionId }) {
    const id = projectId(requestedProjectId);
    const deletion = requestedId(deletionId, '删除操作编号', 'INVALID_GALLERY_DELETION', DELETION_ID);
    return request(
      `/api/projects/${encodeURIComponent(id)}/gallery/trash/${encodeURIComponent(deletion)}/restore`,
      { method: 'POST' },
      validateMutation,
      '恢复图库图片'
    );
  },

  async permanentlyDeleteTrash({ projectId: requestedProjectId, deletionId }) {
    const id = projectId(requestedProjectId);
    const deletion = requestedId(deletionId, '删除操作编号', 'INVALID_GALLERY_DELETION', DELETION_ID);
    return request(
      `/api/projects/${encodeURIComponent(id)}/gallery/trash/${encodeURIComponent(deletion)}`,
      { method: 'DELETE' },
      validateMutation,
      '永久删除图库图片'
    );
  }
});
