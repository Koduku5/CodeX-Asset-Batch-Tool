import {
  GALLERY_REQUEST_ID_PATTERN,
  MAX_GALLERY_IMAGE_BATCH_ITEMS
} from '../../shared/gallery-batch-contract.mjs';
import { browserApiResourceUrl } from './browser-api-fetch.mjs';
import {
  ASSET_TYPES,
  DERIVATION_PRESET_ID,
  IMAGE_GROUP_ID,
  IMAGE_ID,
  envelope,
  fail,
  projectId,
  requestedAssetId,
  requestedId,
  validateCurrentReceipt,
  validateDerivedGroupRevisionReceipt,
  validateDerivationPresetList,
  validateDerivationReceipt,
  validateImageDetail,
  validateImageGroupCurrentVersion,
  validateImageGroupDetail,
  validateImageGroupHistoryPage,
  validateImageGroupList,
  validatePage,
  validateRevisionReceipt,
  validateRevisionReference,
  validateState,
  validateVersionPage
} from './gallery-adapter-contracts.mjs';
import { GalleryLifecycleAdapterBase } from './gallery-lifecycle-adapter.mjs';
import { validateStyleCatalog } from './gallery-style-contract.mjs';
import { validateRevisionHistory } from './gallery-revision-history-contract.mjs';
import {
  validateBrowseMaintenanceStatus,
  validateBrowsePage,
  validateBrowseRebuild
} from './gallery-browse-contract.mjs';
import { createGalleryRequestId } from './gallery-request-id.mjs';
export { GalleryAdapterError } from './gallery-adapter-contracts.mjs';
const NO_ABORT_SIGNAL = /** @type {AbortSignal | undefined} */ (undefined);
export class GalleryAdapter extends GalleryLifecycleAdapterBase {
  async listRevisionHistory({
    projectId: requestedProjectId,
    types,
    query = '',
    offset = 0,
    limit = 48,
    expectedGeneration = /** @type {string | null} */ (null),
    signal = NO_ABORT_SIGNAL
  }) {
    const id = projectId(requestedProjectId);
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit)
      || limit < 1 || limit > 100
      || (expectedGeneration !== null && !/^[a-f0-9]{64}$/u.test(expectedGeneration))
      || (offset > 0 && expectedGeneration === null)) {
      fail('INVALID_GALLERY_PAGE', '返修历史分页条件无效');
    }
    const search = new URLSearchParams({
      query,
      offset: String(offset),
      limit: String(limit),
      ...(types ? { types: types.join(',') } : {}),
      ...(expectedGeneration ? { generation: expectedGeneration } : {})
    });
    const result = await this.request(`/api/projects/${encodeURIComponent(id)}/gallery/revision-history?${search}`, { method: 'GET', signal }, validateRevisionHistory, '读取返修历史');
    if (result.projectId !== id || result.page.offset !== offset || result.page.limit !== limit
      || (expectedGeneration && result.generation !== expectedGeneration)) {
      fail('PROJECT_MISMATCH', '返修历史与请求不一致');
    }
    return result;
  }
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

  previewUrl({ projectId: requestedProjectId, imageId: requestedImageId }) {
    const id = projectId(requestedProjectId);
    const imageId = requestedId(requestedImageId, '图片编号', 'INVALID_IMAGE_ID', IMAGE_ID);
    return browserApiResourceUrl(`${this.baseUrl}/api/projects/${encodeURIComponent(id)}/gallery/${encodeURIComponent(imageId)}/preview`);
  }

  async listBrowsePage({
    projectId: requestedProjectId,
    types,
    query = '',
    limit = 48,
    offset = 0,
    view = 'styles',
    entityId = /** @type {string | null} */ (null),
    expectedGeneration = /** @type {string | null} */ (null),
    interactionId = createGalleryRequestId(),
    signal = NO_ABORT_SIGNAL
  }) {
    const id = projectId(requestedProjectId);
    if (!Array.isArray(types) || new Set(types).size !== types.length
      || types.some((type) => !ASSET_TYPES.has(type))
      || typeof query !== 'string' || query.length > 256 || query.includes('\0')
      || !Number.isSafeInteger(limit) || limit < 1 || limit > 100
      || !Number.isSafeInteger(offset) || offset < 0 || offset > 10_000_000
      || !['styles', 'entities'].includes(view)
      || !(entityId === null || typeof entityId === 'string'
        && entityId.length > 0 && entityId.length <= 256 && !entityId.includes('\0'))
      || (view === 'entities' && entityId !== null)
      || (expectedGeneration !== null && !/^[a-f0-9]{64}$/u.test(expectedGeneration))
      || (offset > 0 && expectedGeneration === null)
      || !/^[a-f0-9]{32}$/u.test(interactionId)) {
      fail('INVALID_GALLERY_PAGE', '图库浏览分页条件无效');
    }
    const search = new URLSearchParams({
      limit: String(limit),
      offset: String(offset),
      query,
      types: types.join(','),
      view,
      ...(entityId ? { entityId } : {}),
      ...(expectedGeneration ? { generation: expectedGeneration } : {})
    });
    const page = await this.request(
      `/api/projects/${encodeURIComponent(id)}/gallery/browse?${search}`,
      { method: 'GET', headers: { 'x-ka-gallery-interaction-id': interactionId }, signal },
      validateBrowsePage,
      '读取图库浏览页'
    );
    if (page.projectId !== id || page.page.offset !== offset || page.page.limit !== limit
      || (expectedGeneration && page.generation !== expectedGeneration)) {
      fail('PROJECT_MISMATCH', '图库浏览页与请求不一致');
    }
    return page;
  }

  async rebuildBrowseProjection({
    projectId: requestedProjectId,
    interactionId = createGalleryRequestId()
  }) {
    const id = projectId(requestedProjectId);
    if (!/^[a-f0-9]{32}$/u.test(interactionId)) {
      fail('INVALID_GALLERY_INTERACTION_ID', '图库交互编号无效');
    }
    const result = await this.request(
      `/api/projects/${encodeURIComponent(id)}/gallery/browse/rebuild`,
      {
        method: 'POST',
        headers: { 'x-ka-gallery-interaction-id': interactionId }
      },
      validateBrowseRebuild,
      '重建图库浏览投影'
    );
    if (result.projectId !== id) fail('PROJECT_MISMATCH', '图库浏览投影不属于当前项目');
    return result;
  }

  async getBrowseMaintenanceStatus({ projectId: requestedProjectId, signal = NO_ABORT_SIGNAL }) {
    const id = projectId(requestedProjectId);
    const status = await this.request(
      `/api/projects/${encodeURIComponent(id)}/gallery/browse/maintenance`,
      { method: 'GET', signal },
      validateBrowseMaintenanceStatus,
      '读取图库同步状态'
    );
    if (status.projectId !== id) fail('PROJECT_MISMATCH', '图库同步状态不属于当前项目');
    return status;
  }

  async listStyles({ projectId: requestedProjectId, signal = NO_ABORT_SIGNAL }) {
    const id = projectId(requestedProjectId);
    const catalog = await this.request(`/api/projects/${encodeURIComponent(id)}/gallery/styles`,
      { method: 'GET', signal }, validateStyleCatalog, '读取图库造型');
    if (catalog.projectId !== id) fail('PROJECT_MISMATCH', '图库造型不属于当前项目');
    return catalog;
  }

  async getState({ projectId: requestedProjectId, signal = NO_ABORT_SIGNAL }) {
    const id = projectId(requestedProjectId);
    const state = await this.request(
      `/api/projects/${encodeURIComponent(id)}/gallery`,
      { method: 'GET', signal },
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
    expectedGeneration = /** @type {string | null} */ (null),
    signal = NO_ABORT_SIGNAL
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
      { method: 'GET', signal },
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
    expectedGeneration = /** @type {string | null} */ (null),
    signal = NO_ABORT_SIGNAL
  }) {
    const id = projectId(requestedProjectId);
    const idOfAsset = requestedAssetId(assetId);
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
      `/api/projects/${encodeURIComponent(id)}/gallery/assets/${encodeURIComponent(idOfAsset)}/versions?${search}`,
      { method: 'GET', signal },
      validateVersionPage,
      '读取图库版本分页'
    );
    if (page.projectId !== id || page.assetId !== idOfAsset) {
      fail('PROJECT_MISMATCH', '图库版本分页与请求不一致');
    }
    if (page.page.offset !== offset || page.page.limit !== limit
      || (expectedGeneration && page.generation !== expectedGeneration)) {
      fail('INVALID_RESPONSE', '图库版本分页与请求代际或边界不一致');
    }
    return page;
  }

  async listImageGroups({ projectId: requestedProjectId, assetId, signal = NO_ABORT_SIGNAL }) {
    const id = projectId(requestedProjectId);
    const idOfAsset = requestedAssetId(assetId);
    const result = await this.request(
      `/api/projects/${encodeURIComponent(id)}/gallery/assets/${encodeURIComponent(idOfAsset)}/groups`,
      { method: 'GET', signal },
      validateImageGroupList,
      '读取图片组列表'
    );
    if (result.projectId !== id || result.assetId !== idOfAsset) {
      fail('PROJECT_MISMATCH', '图片组列表与请求不一致');
    }
    return result;
  }

  async getImageGroup({ projectId: requestedProjectId, groupId: requestedGroupId, signal = NO_ABORT_SIGNAL }) {
    const id = projectId(requestedProjectId);
    const groupId = requestedId(
      requestedGroupId, '图片组编号', 'INVALID_GALLERY_GROUP_ID', IMAGE_GROUP_ID
    );
    const result = await this.request(
      `/api/projects/${encodeURIComponent(id)}/gallery/groups/${encodeURIComponent(groupId)}`,
      { method: 'GET', signal },
      validateImageGroupDetail,
      '读取图片组详情'
    );
    if (result.projectId !== id || result.groupId !== groupId) {
      fail('PROJECT_MISMATCH', '图片组详情与请求不一致');
    }
    return result;
  }

  async getImageGroupCurrentVersion({ projectId: requestedProjectId, groupId: requestedGroupId, signal = NO_ABORT_SIGNAL }) {
    const id = projectId(requestedProjectId);
    const groupId = requestedId(
      requestedGroupId, '图片组编号', 'INVALID_GALLERY_GROUP_ID', IMAGE_GROUP_ID
    );
    const result = await this.request(
      `/api/projects/${encodeURIComponent(id)}/gallery/groups/${encodeURIComponent(groupId)}/current`,
      { method: 'GET', signal },
      validateImageGroupCurrentVersion,
      '读取图片组当前版本'
    );
    if (result.projectId !== id || result.groupId !== groupId) {
      fail('PROJECT_MISMATCH', '图片组当前版本与请求不一致');
    }
    return result;
  }

  async listImageGroupHistory({
    projectId: requestedProjectId,
    groupId: requestedGroupId,
    limit = 24,
    offset = 0,
    expectedGeneration = null,
    signal = NO_ABORT_SIGNAL
  }) {
    const id = projectId(requestedProjectId);
    const groupId = requestedId(
      requestedGroupId, '图片组编号', 'INVALID_GALLERY_GROUP_ID', IMAGE_GROUP_ID
    );
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100
      || !Number.isSafeInteger(offset) || offset < 0 || offset > 10_000_000
      || (expectedGeneration !== null && !/^[a-f0-9]{64}$/u.test(expectedGeneration))
      || (offset > 0 && expectedGeneration === null)) {
      fail('INVALID_GALLERY_PAGE', '图片组历史分页条件无效');
    }
    const search = new URLSearchParams({
      limit: String(limit),
      offset: String(offset),
      ...(expectedGeneration ? { generation: expectedGeneration } : {})
    });
    const result = await this.request(
      `/api/projects/${encodeURIComponent(id)}/gallery/groups/${encodeURIComponent(groupId)}/history?${search}`,
      { method: 'GET', signal },
      validateImageGroupHistoryPage,
      '读取图片组历史分页'
    );
    if (result.projectId !== id || result.groupId !== groupId
      || result.page.limit !== limit || result.page.offset !== offset
      || (expectedGeneration && result.generation !== expectedGeneration)) {
      fail('PROJECT_MISMATCH', '图片组历史分页与请求不一致');
    }
    return result;
  }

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
    const receipt = await this.request(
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
  }

  async getImageDetail({ projectId: requestedProjectId, imageId: requestedImageId, signal = NO_ABORT_SIGNAL }) {
    const id = projectId(requestedProjectId);
    const imageId = requestedId(requestedImageId, '图片编号', 'INVALID_IMAGE_ID', IMAGE_ID);
    const detail = await this.request(
      `/api/projects/${encodeURIComponent(id)}/gallery/${encodeURIComponent(imageId)}`,
      { method: 'GET', signal },
      validateImageDetail,
      '读取图片详情'
    );
    if (detail.projectId !== id || detail.imageId !== imageId) fail('PROJECT_MISMATCH', '图片详情与请求不一致');
    return detail;
  }

  async listDerivationPresets({ projectId: requestedProjectId, signal = NO_ABORT_SIGNAL }) {
    const id = projectId(requestedProjectId);
    return this.request(
      `/api/projects/${encodeURIComponent(id)}/gallery/derivation-presets`,
      { method: 'GET', signal },
      validateDerivationPresetList,
      '读取图片衍生预设'
    );
  }

  /** @param {Parameters<import("../features/gallery/gallery-types").GalleryAdapterLike["createDerivation"]>[0]} input */
  async createDerivation({
    projectId: requestedProjectId,
    imageIds: requestedImageIds,
    presetId: requestedPresetId,
    requestId: requestedRequestId,
    instruction,
    parameters,
    target: derivationTarget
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
    const presetId = requestedPresetId == null ? null : requestedId(
      requestedPresetId,
      '衍生预设编号',
      'INVALID_DERIVATION',
      DERIVATION_PRESET_ID
    );
    const requestId = requestedId(
      requestedRequestId,
      '衍生请求编号',
      'INVALID_DERIVATION',
      GALLERY_REQUEST_ID_PATTERN
    );
    const receipt = await this.request(
      `/api/projects/${encodeURIComponent(id)}/gallery/derivations`,
      {
        method: 'POST',
        body: JSON.stringify({ imageIds, presetId, requestId, ...(derivationTarget ? { target: derivationTarget } : {}), ...(instruction === undefined ? {} : { instruction }), ...(parameters === undefined ? {} : { parameters }) }),
        retryNetwork: true
      },
      validateDerivationReceipt,
      '创建衍生任务'
    );
    if (receipt.projectId !== id
      || receipt.sourceImageIds.length !== imageIds.length
      || receipt.sourceImageIds.some((imageId, index) => imageId !== imageIds[index])
      || receipt.targets.some((target, index) => (
        target.sourceImageId !== imageIds[index]
        || target.imageId !== receipt.imageIds[index]
        || target.purpose !== (receipt.preset?.outputPurpose ?? (derivationTarget ? 'primary' : 'supplementary'))
      ))
      || (receipt.preset?.id ?? null) !== presetId) {
      fail('PROJECT_MISMATCH', '衍生任务回执与请求不一致');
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
      GALLERY_REQUEST_ID_PATTERN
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

  async createDerivedGroupRevision({
    projectId: requestedProjectId,
    groupId: requestedGroupId,
    imageId: requestedImageId,
    instruction,
    requestId: requestedRequestId
  }) {
    const id = projectId(requestedProjectId);
    const groupId = requestedId(
      requestedGroupId, '图片组编号', 'INVALID_REVISION', IMAGE_GROUP_ID
    );
    const imageId = requestedId(requestedImageId, '图片编号', 'INVALID_REVISION', IMAGE_ID);
    if (typeof instruction !== 'string' || !instruction.trim()
      || instruction.length > 4000 || instruction.includes('\0')) {
      fail('INVALID_REVISION', '请输入不超过 4000 字的返修意见');
    }
    const requestId = requestedId(
      requestedRequestId, '返修请求编号', 'INVALID_REVISION', /^[a-f0-9]{32}$/u
    );
    const receipt = await this.request(
      `/api/projects/${encodeURIComponent(id)}/gallery/groups/${encodeURIComponent(groupId)}/revisions`,
      {
        method: 'POST',
        body: JSON.stringify({ imageId, instruction: instruction.trim(), requestId }),
        retryNetwork: true
      },
      validateDerivedGroupRevisionReceipt,
      '创建衍生图组返修批次'
    );
    if (receipt.projectId !== id || receipt.groupId !== groupId
      || receipt.sourceImageId !== imageId) {
      fail('PROJECT_MISMATCH', '衍生图组返修回执与请求不一致');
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
