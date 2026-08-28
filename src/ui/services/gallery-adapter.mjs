import { MAX_GALLERY_IMAGE_BATCH_ITEMS } from '../../shared/gallery-batch-contract.mjs';
import { browserApiResourceUrl } from './browser-api-fetch.mjs';
import {
  ASSET_TYPES,
  DERIVATION_PRESET_ID,
  IMAGE_ID,
  envelope,
  exactKeys,
  fail,
  projectId,
  requestedId,
  responseId,
  validateCurrentReceipt,
  validateDerivationPresetList,
  validateDerivationReceipt,
  validateImageDetail,
  validatePage,
  validateRevisionReceipt,
  validateRevisionReference,
  validateState,
  validateVersionPage
} from './gallery-adapter-contracts.mjs';
import {
  DELETION_ID, EXTERNAL_ASSET_ID, FORMAL_ASSET_TYPES, IMPORT_ID,
  validateImportTargets, validateMutation, validateTrashState
} from './gallery-import-adapter-contracts.mjs';
import { GalleryRevisionAdapterBase } from './gallery-revision-adapter.mjs';
export { GalleryAdapterError } from './gallery-adapter-contracts.mjs';
export class GalleryAdapter extends GalleryRevisionAdapterBase {
  constructor({
    bridge = globalThis.kaDesktopBridge ?? null,
    fetchImpl = globalThis.fetch?.bind(globalThis),
    baseUrl = ''
  } = {}) {
    super();
    this.bridge = bridge;
    this.fetchImpl = fetchImpl;
    this.baseUrl = String(baseUrl || '').replace(/\/+$/u, '');
  }

  async request(pathname, init, validator, label) {
    if (typeof this.fetchImpl !== 'function') fail('CAPABILITY_UNAVAILABLE', '图库接口不可用');
    let response;
    const { retryNetwork = false, ...requestInit } = init;
    for (let attempt = 0; attempt < (retryNetwork ? 2 : 1); attempt += 1) {
      try {
        response = await this.fetchImpl(`${this.baseUrl}${pathname}`, {
          ...requestInit,
          headers: {
            accept: 'application/json',
            ...(typeof requestInit.body === 'string' ? { 'content-type': 'application/json' } : {}),
            ...requestInit.headers
          }
        });
        break;
      } catch (error) {
        if (attempt === 0 && retryNetwork) continue;
        fail('NETWORK_ERROR', `${label}请求失败`, error);
      }
    }
    if (!response) fail('NETWORK_ERROR', `${label}请求失败`);
    let payload;
    try { payload = await response.json(); } catch (error) { fail('INVALID_RESPONSE', `${label}未返回有效 JSON`, error); }
    if (!response.ok) fail(payload?.error?.code || 'HTTP_ERROR', payload?.error?.message || `${label}失败`);
    return envelope(payload, validator, label);
  }

  imageUrl({ projectId: requestedProjectId, imageId: requestedImageId }) {
    const id = projectId(requestedProjectId);
    const imageId = requestedId(requestedImageId, '图片编号', 'INVALID_IMAGE_ID', IMAGE_ID);
    return browserApiResourceUrl(`${this.baseUrl}/api/projects/${encodeURIComponent(id)}/gallery/${encodeURIComponent(imageId)}/content`);
  }

  thumbnailUrl({ projectId: requestedProjectId, imageId: requestedImageId }) {
    const id = projectId(requestedProjectId);
    const imageId = requestedId(requestedImageId, '图片编号', 'INVALID_IMAGE_ID', IMAGE_ID);
    return browserApiResourceUrl(`${this.baseUrl}/api/projects/${encodeURIComponent(id)}/gallery/${encodeURIComponent(imageId)}/thumbnail`);
  }

  trashImageUrl({ projectId: requestedProjectId, deletionId, imageId: requestedImageId }) {
    const id = projectId(requestedProjectId);
    const imageId = requestedId(requestedImageId, '图片编号', 'INVALID_IMAGE_ID', IMAGE_ID);
    const deletion = requestedId(deletionId, '删除操作编号', 'INVALID_GALLERY_DELETION', DELETION_ID);
    return browserApiResourceUrl(
      `${this.baseUrl}/api/projects/${encodeURIComponent(id)}/gallery/trash/${encodeURIComponent(deletion)}/${encodeURIComponent(imageId)}/content`
    );
  }

  async getState({ projectId: requestedProjectId }) {
    const id = projectId(requestedProjectId);
    const state = await this.request(
      `/api/projects/${encodeURIComponent(id)}/gallery`,
      { method: 'GET' },
      validateState,
      '读取图库'
    );
    if (state.projectId !== id) fail('PROJECT_MISMATCH', '图库状态不属于当前项目');
    return state;
  }

  async listPage({
    projectId: requestedProjectId,
    types,
    query = '',
    limit = 48,
    offset = 0,
    refresh = false,
    expectedGeneration = /** @type {string | null} */ (null)
  }) {
    const id = projectId(requestedProjectId);
    if (!Array.isArray(types)
      || new Set(types).size !== types.length
      || types.some((type) => !ASSET_TYPES.has(type))) {
      fail('INVALID_GALLERY_FILTER', '图库资产类型筛选无效');
    }
    if (typeof query !== 'string' || query.length > 256 || query.includes('\0')) {
      fail('INVALID_GALLERY_QUERY', '图库搜索条件无效');
    }
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100
      || !Number.isSafeInteger(offset) || offset < 0 || offset > 10_000_000
      || typeof refresh !== 'boolean'
      || (expectedGeneration !== null && !/^[a-f0-9]{64}$/u.test(expectedGeneration))
      || (offset > 0 && expectedGeneration === null)) {
      fail('INVALID_GALLERY_PAGE', '图库分页条件无效');
    }
    const search = new URLSearchParams({
      limit: String(limit),
      offset: String(offset),
      query,
      types: types.join(','),
      refresh: refresh ? '1' : '0',
      ...(expectedGeneration ? { generation: expectedGeneration } : {})
    });
    const page = await this.request(
      `/api/projects/${encodeURIComponent(id)}/gallery?${search}`,
      { method: 'GET' },
      validatePage,
      '读取图库分页'
    );
    if (page.projectId !== id) fail('PROJECT_MISMATCH', '图库分页不属于当前项目');
    if (page.page.offset !== offset || page.page.limit !== limit
      || (expectedGeneration && page.generation !== expectedGeneration)) {
      fail('INVALID_RESPONSE', '图库分页与请求代际或边界不一致');
    }
    return page;
  }

  async listVersions({
    projectId: requestedProjectId,
    assetId,
    limit = 50,
    offset = 0,
    expectedGeneration = /** @type {string | null} */ (null)
  }) {
    const id = projectId(requestedProjectId);
    if (typeof assetId !== 'string' || !assetId.trim() || assetId.length > 128
      || assetId.includes('\0') || assetId.includes('/')) {
      fail('INVALID_GALLERY_ASSET_ID', '图库资产编号无效');
    }
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100
      || !Number.isSafeInteger(offset) || offset < 0 || offset > 10_000_000) {
      fail('INVALID_GALLERY_PAGE', '图库版本分页条件无效');
    }
    if ((expectedGeneration !== null && !/^[a-f0-9]{64}$/u.test(expectedGeneration))
      || (offset > 0 && expectedGeneration === null)) {
      fail('INVALID_GALLERY_PAGE', '图库版本分页 generation 无效');
    }
    const search = new URLSearchParams({
      limit: String(limit),
      offset: String(offset),
      ...(expectedGeneration ? { generation: expectedGeneration } : {})
    });
    const page = await this.request(
      `/api/projects/${encodeURIComponent(id)}/gallery/assets/${encodeURIComponent(assetId)}/versions?${search}`,
      { method: 'GET' },
      validateVersionPage,
      '读取图库版本分页'
    );
    if (page.projectId !== id || page.assetId !== assetId) {
      fail('PROJECT_MISMATCH', '图库版本分页与请求不一致');
    }
    if (page.page.offset !== offset || page.page.limit !== limit
      || (expectedGeneration && page.generation !== expectedGeneration)) {
      fail('INVALID_RESPONSE', '图库版本分页与请求代际或边界不一致');
    }
    return page;
  }

  async setCurrent({ projectId: requestedProjectId, imageId: requestedImageId }) {
    const id = projectId(requestedProjectId);
    const imageId = requestedId(requestedImageId, '图片编号', 'INVALID_IMAGE_ID', IMAGE_ID);
    const receipt = await this.request(
      `/api/projects/${encodeURIComponent(id)}/gallery/${encodeURIComponent(imageId)}/current`,
      { method: 'POST' },
      validateCurrentReceipt,
      '设置当前版本'
    );
    if (receipt.projectId !== id || receipt.imageId !== imageId) fail('PROJECT_MISMATCH', '当前版本回执与请求不一致');
    return receipt;
  }

  async getImageDetail({ projectId: requestedProjectId, imageId: requestedImageId }) {
    const id = projectId(requestedProjectId);
    const imageId = requestedId(requestedImageId, '图片编号', 'INVALID_IMAGE_ID', IMAGE_ID);
    const detail = await this.request(
      `/api/projects/${encodeURIComponent(id)}/gallery/${encodeURIComponent(imageId)}`,
      { method: 'GET' },
      validateImageDetail,
      '读取图片详情'
    );
    if (detail.projectId !== id || detail.imageId !== imageId) fail('PROJECT_MISMATCH', '图片详情与请求不一致');
    return detail;
  }

  async listImportTargets({
    projectId: requestedProjectId,
    query = '',
    assetType = null,
    limit = 50,
    offset = 0
  }) {
    const id = projectId(requestedProjectId);
    if (typeof query !== 'string' || query.length > 256
      || (assetType !== null && !FORMAL_ASSET_TYPES.has(assetType))
      || !Number.isSafeInteger(limit) || limit < 1 || limit > 100
      || !Number.isSafeInteger(offset) || offset < 0) {
      fail('INVALID_GALLERY_IMPORT_TARGET_QUERY', '图库绑定目标查询无效');
    }
    const search = new URLSearchParams({
      query,
      limit: String(limit),
      offset: String(offset),
      ...(assetType ? { assetType } : {})
    });
    return this.request(
      `/api/projects/${encodeURIComponent(id)}/gallery/import-targets?${search}`,
      { method: 'GET' },
      validateImportTargets,
      '读取图库导入目标'
    );
  }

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
    return this.request(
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
  }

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
    return this.request(
      `/api/projects/${encodeURIComponent(id)}/gallery/external-assets/${encodeURIComponent(externalAssetId)}/binding`,
      {
        method: 'PUT',
        body: JSON.stringify({ targetAssetType, targetAssetId })
      },
      validateMutation,
      '绑定图库外部资产'
    );
  }

  async unbindExternalAsset({ projectId: requestedProjectId, externalAssetId }) {
    const id = projectId(requestedProjectId);
    if (!EXTERNAL_ASSET_ID.test(externalAssetId)) {
      fail('INVALID_GALLERY_BINDING', '图库外部资产编号无效');
    }
    return this.request(
      `/api/projects/${encodeURIComponent(id)}/gallery/external-assets/${encodeURIComponent(externalAssetId)}/binding`,
      { method: 'DELETE' },
      validateMutation,
      '解除图库外部资产绑定'
    );
  }

  async deleteGalleryImages({
    projectId: requestedProjectId,
    imageId: requestedImageId,
    scope
  }) {
    const id = projectId(requestedProjectId);
    const imageId = requestedId(requestedImageId, '图片编号', 'INVALID_IMAGE_ID', IMAGE_ID);
    if (!['branch', 'asset'].includes(scope)) fail('INVALID_GALLERY_DELETION', '图库删除范围无效');
    return this.request(
      `/api/projects/${encodeURIComponent(id)}/gallery/deletions`,
      { method: 'POST', body: JSON.stringify({ imageId, scope }) },
      validateMutation,
      '删除图库图片'
    );
  }

  async listTrash({ projectId: requestedProjectId }) {
    const id = projectId(requestedProjectId);
    const result = await this.request(
      `/api/projects/${encodeURIComponent(id)}/gallery/trash`,
      { method: 'GET' },
      validateTrashState,
      '读取图库回收站'
    );
    if (result.projectId !== id) fail('PROJECT_MISMATCH', '回收站不属于当前项目');
    return result;
  }

  async restoreTrash({ projectId: requestedProjectId, deletionId }) {
    const id = projectId(requestedProjectId);
    const deletion = requestedId(deletionId, '删除操作编号', 'INVALID_GALLERY_DELETION', DELETION_ID);
    return this.request(
      `/api/projects/${encodeURIComponent(id)}/gallery/trash/${encodeURIComponent(deletion)}/restore`,
      { method: 'POST' },
      validateMutation,
      '恢复图库图片'
    );
  }

  async permanentlyDeleteTrash({ projectId: requestedProjectId, deletionId }) {
    const id = projectId(requestedProjectId);
    const deletion = requestedId(deletionId, '删除操作编号', 'INVALID_GALLERY_DELETION', DELETION_ID);
    return this.request(
      `/api/projects/${encodeURIComponent(id)}/gallery/trash/${encodeURIComponent(deletion)}`,
      { method: 'DELETE' },
      validateMutation,
      '永久删除图库图片'
    );
  }

  async listDerivationPresets({ projectId: requestedProjectId }) {
    const id = projectId(requestedProjectId);
    return this.request(
      `/api/projects/${encodeURIComponent(id)}/gallery/derivation-presets`,
      { method: 'GET' },
      validateDerivationPresetList,
      '读取图片衍生预设'
    );
  }

  async createDerivation({
    projectId: requestedProjectId,
    imageIds: requestedImageIds,
    presetId: requestedPresetId,
    requestId: requestedRequestId
  }) {
    const id = projectId(requestedProjectId);
    if (!Array.isArray(requestedImageIds) || requestedImageIds.length < 1
      || requestedImageIds.length > MAX_GALLERY_IMAGE_BATCH_ITEMS) {
      fail('INVALID_DERIVATION', `请选择 1 至 ${MAX_GALLERY_IMAGE_BATCH_ITEMS} 张角色图片`);
    }
    const imageIds = requestedImageIds.map((imageId, index) => (
      requestedId(imageId, `图片编号 ${index + 1}`, 'INVALID_DERIVATION', IMAGE_ID)
    ));
    if (new Set(imageIds).size !== imageIds.length) fail('INVALID_DERIVATION', '角色图片不得重复');
    const presetId = requestedId(
      requestedPresetId,
      '衍生预设编号',
      'INVALID_DERIVATION',
      DERIVATION_PRESET_ID
    );
    const requestId = requestedId(
      requestedRequestId,
      '衍生请求编号',
      'INVALID_DERIVATION',
      /^[a-f0-9]{32}$/u
    );
    const receipt = await this.request(
      `/api/projects/${encodeURIComponent(id)}/gallery/derivations`,
      {
        method: 'POST',
        body: JSON.stringify({ imageIds, presetId, requestId }),
        retryNetwork: true
      },
      validateDerivationReceipt,
      '创建三视图任务'
    );
    if (receipt.projectId !== id
      || receipt.sourceImageIds.length !== imageIds.length
      || receipt.sourceImageIds.some((imageId, index) => imageId !== imageIds[index])
      || receipt.preset.id !== presetId) {
      fail('PROJECT_MISMATCH', '三视图任务回执与请求不一致');
    }
    return receipt;
  }

  async createRevision({
    projectId: requestedProjectId, imageIds: requestedImageIds, instruction,
    mode = 'image_edit', referenceIds = /** @type {string[]} */ ([]),
    requestId: requestedRequestId
  }) {
    const id = projectId(requestedProjectId);
    if (!Array.isArray(requestedImageIds) || requestedImageIds.length === 0
      || requestedImageIds.length > MAX_GALLERY_IMAGE_BATCH_ITEMS) {
      fail('INVALID_REVISION', `请选择 1 至 ${MAX_GALLERY_IMAGE_BATCH_ITEMS} 张需要返修的图片`);
    }
    const imageIds = requestedImageIds.map((item) => requestedId(item, '图片编号', 'INVALID_REVISION', IMAGE_ID));
    if (new Set(imageIds).size !== imageIds.length) fail('INVALID_REVISION', '返修图片不得重复');
    if (typeof instruction !== 'string' || !instruction.trim() || instruction.length > 4000 || instruction.includes('\0')) {
      fail('INVALID_REVISION', '请输入不超过 4000 字的返修意见');
    }
    if (!['image_edit', 'prompt_redraw'].includes(mode)
      || !Array.isArray(referenceIds) || referenceIds.length > 4
      || new Set(referenceIds).size !== referenceIds.length
      || referenceIds.some((imageId) => !IMAGE_ID.test(imageId))) {
      fail('INVALID_REVISION', '返修模式或补充参考图无效');
    }
    if (mode !== 'prompt_redraw' && referenceIds.length) {
      fail('INVALID_REVISION', '只有按 Prompt 重绘可以使用补充参考图');
    }
    const requestId = requestedId(
      requestedRequestId,
      '返修请求编号',
      'INVALID_REVISION',
      /^[a-f0-9]{32}$/u
    );
    const receipt = await this.request(
      `/api/projects/${encodeURIComponent(id)}/gallery/revisions`,
      {
        method: 'POST',
        body: JSON.stringify({
          imageIds,
          instruction: instruction.trim(),
          requestId,
          ...(mode === 'prompt_redraw' ? { mode, referenceIds } : {})
        }),
        retryNetwork: true
      },
      validateRevisionReceipt,
      '创建返修批次'
    );
    if (receipt.projectId !== id || receipt.imageIds.length !== imageIds.length) {
      fail('PROJECT_MISMATCH', '返修批次回执与请求不一致');
    }
    return receipt;
  }

  async uploadRevisionReference({ projectId: requestedProjectId, file }) {
    const id = projectId(requestedProjectId);
    if (!(file instanceof Blob) || typeof file.name !== 'string' || !file.name) {
      fail('INVALID_REVISION_REFERENCE', '请选择图库返修参考图片');
    }
    return this.request(
      `/api/projects/${encodeURIComponent(id)}/gallery/revision-references`,
      {
        method: 'PUT',
        headers: { 'content-type': 'application/octet-stream', 'x-ka-filename': encodeURIComponent(file.name) },
        body: file
      },
      validateRevisionReference,
      '上传图库返修参考图'
    );
  }

  revisionReferenceContentUrl({ projectId: requestedProjectId, referenceId }) {
    const id = projectId(requestedProjectId);
    const ref = requestedId(referenceId, '图库返修参考图编号', 'INVALID_REVISION_REFERENCE', IMAGE_ID);
    return browserApiResourceUrl(`/api/projects/${encodeURIComponent(id)}/gallery/revision-references/${encodeURIComponent(ref)}/content`);
  }
}
