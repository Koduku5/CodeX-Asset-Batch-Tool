import { browserApiResourceUrl } from './browser-api-fetch.mjs';

import {
  ASSET_TYPES,
  BATCH_ID,
  createGalleryDtoValidators,
  DERIVATION_PRESET_ID,
  IMAGE_ID
} from './gallery-adapter-dto.mjs';

const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
const DISPATCH_MODES = new Set(['codex-desktop-task', 'clipboard-fallback']);

export class GalleryAdapterError extends Error {
  constructor(code, message, cause = null) {
    super(message);
    this.name = 'GalleryAdapterError';
    this.code = code;
    this.cause = cause;
  }
}

const fail = (code, message, cause) => { throw new GalleryAdapterError(code, message, cause); };
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const exactKeys = (value, keys) => isObject(value)
  && Object.keys(value).sort().join('\0') === [...keys].sort().join('\0');
const projectId = (value) => {
  if (typeof value !== 'string' || !PROJECT_ID.test(value)) fail('INVALID_PROJECT_ID', '项目编号无效');
  return value;
};
const responseId = (value, label, pattern) => {
  if (typeof value !== 'string' || !pattern.test(value)) fail('INVALID_RESPONSE', `${label}无效`);
  return value;
};
const requestedId = (value, label, code, pattern) => {
  if (typeof value !== 'string' || !pattern.test(value)) fail(code, `${label}无效`);
  return value;
};
const boundedText = (value, label, { max = 32767, empty = false } = {}) => {
  if (typeof value !== 'string' || (!empty && !value.trim()) || value.length > max || value.includes('\0')) {
    fail('INVALID_RESPONSE', `${label}无效`);
  }
  return value;
};
const nullableText = (value, label, max = 32767) => value === undefined || value === null || value === ''
  ? null
  : boundedText(value, label, { max });
const count = (value, label) => Number.isSafeInteger(value) && value >= 0
  ? value
  : fail('INVALID_RESPONSE', `${label}无效`);
const dimension = (value, label) => value === null
  ? null
  : Number.isSafeInteger(value) && value > 0
    ? value
    : fail('INVALID_RESPONSE', `${label}无效`);
const enumValue = (value, values, label) => values.has(value)
  ? value
  : fail('INVALID_RESPONSE', `${label}无效`);
const hasOnlyKeys = (value, required, optional = []) => isObject(value)
  && required.every((key) => Object.hasOwn(value, key))
  && Object.keys(value).every((key) => required.includes(key) || optional.includes(key));

const {
  validateCurrentReceipt,
  validateDerivationPresetList,
  validateDerivationReceipt,
  validateImageDetail,
  validatePage,
  validateRevisionBatchList,
  validateRevisionBatchStatus,
  validateRevisionReceipt,
  validateState,
  validateVersionPage
} = createGalleryDtoValidators({
  exactKeys,
  hasOnlyKeys,
  projectId,
  responseId,
  boundedText,
  nullableText,
  count,
  dimension,
  enumValue,
  fail
});

const envelope = (payload, validator, label) => {
  if (!exactKeys(payload, ['ok', 'data']) || payload.ok !== true) fail('INVALID_RESPONSE', `${label}响应无效`);
  return validator(payload.data);
};

export class GalleryAdapter {
  constructor({
    bridge = globalThis.kaDesktopBridge ?? null,
    fetchImpl = globalThis.fetch?.bind(globalThis),
    baseUrl = ''
  } = {}) {
    this.bridge = bridge;
    this.fetchImpl = fetchImpl;
    this.baseUrl = String(baseUrl || '').replace(/\/+$/u, '');
  }

  async request(pathname, init, validator, label) {
    if (typeof this.fetchImpl !== 'function') fail('CAPABILITY_UNAVAILABLE', '图库接口不可用');
    let response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${pathname}`, {
        ...init,
        headers: {
          accept: 'application/json',
          ...(typeof init.body === 'string' ? { 'content-type': 'application/json' } : {})
        }
      });
    } catch (error) {
      fail('NETWORK_ERROR', `${label}请求失败`, error);
    }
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
    presetId: requestedPresetId
  }) {
    const id = projectId(requestedProjectId);
    if (!Array.isArray(requestedImageIds) || requestedImageIds.length < 1
      || requestedImageIds.length > 50) {
      fail('INVALID_DERIVATION', '请选择 1 至 50 张角色图片');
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
    const receipt = await this.request(
      `/api/projects/${encodeURIComponent(id)}/gallery/derivations`,
      { method: 'POST', body: JSON.stringify({ imageIds, presetId }) },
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

  async createRevision({ projectId: requestedProjectId, imageIds: requestedImageIds, instruction }) {
    const id = projectId(requestedProjectId);
    if (!Array.isArray(requestedImageIds) || requestedImageIds.length === 0 || requestedImageIds.length > 50) {
      fail('INVALID_REVISION', '请选择 1 至 50 张需要返修的图片');
    }
    const imageIds = requestedImageIds.map((item) => requestedId(item, '图片编号', 'INVALID_REVISION', IMAGE_ID));
    if (new Set(imageIds).size !== imageIds.length) fail('INVALID_REVISION', '返修图片不得重复');
    if (typeof instruction !== 'string' || !instruction.trim() || instruction.length > 4000 || instruction.includes('\0')) {
      fail('INVALID_REVISION', '请输入不超过 4000 字的返修意见');
    }
    const receipt = await this.request(
      `/api/projects/${encodeURIComponent(id)}/gallery/revisions`,
      { method: 'POST', body: JSON.stringify({ imageIds, instruction: instruction.trim() }) },
      validateRevisionReceipt,
      '创建返修批次'
    );
    if (receipt.projectId !== id || receipt.imageIds.length !== imageIds.length) {
      fail('PROJECT_MISMATCH', '返修批次回执与请求不一致');
    }
    return receipt;
  }


  async listRevisionBatches({ projectId: requestedProjectId }) {
    const id = projectId(requestedProjectId);
    const result = await this.request(
      `/api/projects/${encodeURIComponent(id)}/gallery/revisions`,
      { method: 'GET' },
      validateRevisionBatchList,
      '读取返修批次'
    );
    if (result.projectId !== id
      || result.batches.some((batch) => batch.projectId !== id)) {
      fail('PROJECT_MISMATCH', '返修批次列表不属于当前项目');
    }
    return result;
  }

  async getRevisionBatch({ projectId: requestedProjectId, batchId: requestedBatchId }) {
    const id = projectId(requestedProjectId);
    const batchId = requestedId(requestedBatchId, '返修批次编号', 'INVALID_REVISION', BATCH_ID);
    const result = await this.request(
      `/api/projects/${encodeURIComponent(id)}/gallery/revisions/${encodeURIComponent(batchId)}`,
      { method: 'GET' },
      validateRevisionBatchStatus,
      '读取返修批次状态'
    );
    if (result.projectId !== id || result.batchId !== batchId) {
      fail('PROJECT_MISMATCH', '返修批次状态与请求不一致');
    }
    return result;
  }

  async redispatchRevision({ projectId: requestedProjectId, batchId: requestedBatchId }) {
    const id = projectId(requestedProjectId);
    const batchId = requestedId(requestedBatchId, '返修批次编号', 'INVALID_REVISION', BATCH_ID);
    const result = await this.request(
      `/api/projects/${encodeURIComponent(id)}/gallery/revisions/${encodeURIComponent(batchId)}/redispatch`,
      { method: 'POST' },
      validateRevisionBatchStatus,
      '重新派发返修批次'
    );
    if (result.projectId !== id || result.batchId !== batchId) {
      fail('PROJECT_MISMATCH', '返修批次重派回执与请求不一致');
    }
    return result;
  }

  async prepareRevision({ projectId: requestedProjectId, batchId: requestedBatchId }) {
    const id = projectId(requestedProjectId);
    const batchId = requestedId(requestedBatchId, '返修批次编号', 'INVALID_REVISION', BATCH_ID);
    if (typeof this.bridge?.prepareGalleryImageRevision !== 'function') {
      return Object.freeze({ available: false, prepared: false });
    }
    let payload;
    try {
      payload = await this.bridge.prepareGalleryImageRevision({ projectId: id, batchId });
    } catch (error) {
      fail('HANDOFF_FAILED', '返修批次交接失败', error);
    }
    if (payload?.ok === false) fail(payload.error?.code || 'HANDOFF_FAILED', payload.error?.message || '返修批次交接失败');
    const data = payload?.ok === true ? payload.data : payload;
    if (!exactKeys(data, [
      'projectId', 'batchId', 'copied', 'codexOpened', 'sessionDispatched', 'dispatchMode'
    ]) || projectId(data.projectId) !== id || responseId(data.batchId, 'batchId', BATCH_ID) !== batchId
      || data.copied !== true || typeof data.codexOpened !== 'boolean'
      || typeof data.sessionDispatched !== 'boolean' || !DISPATCH_MODES.has(data.dispatchMode)
      || (data.sessionDispatched && (!data.codexOpened || data.dispatchMode !== 'codex-desktop-task'))
      || (!data.sessionDispatched && data.dispatchMode !== 'clipboard-fallback')) {
      fail('INVALID_RESPONSE', '返修批次交接回执无效');
    }
    return Object.freeze({
      available: true,
      prepared: true,
      projectId: id,
      batchId,
      copied: true,
      codexOpened: data.codexOpened,
      sessionDispatched: data.sessionDispatched,
      dispatchMode: data.dispatchMode
    });
  }
}
