import {
  ASSET_TYPES,
  fail,
  projectId,
  validatePage,
  validateState
} from './gallery-adapter-contracts.mjs';
import {
  validateBrowseMaintenanceStatus,
  validateBrowsePage,
  validateBrowseRebuild
} from './gallery-browse-contract.mjs';
import { createGalleryRequestId } from './gallery-request-id.mjs';
import { validateStyleCatalog } from './gallery-style-contract.mjs';

const NO_ABORT_SIGNAL = /** @type {AbortSignal | undefined} */ (undefined);

export const createGalleryBrowseOperations = ({ request }) => Object.freeze({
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
    const page = await request(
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
  },

  async rebuildBrowseProjection({
    projectId: requestedProjectId,
    interactionId = createGalleryRequestId()
  }) {
    const id = projectId(requestedProjectId);
    if (!/^[a-f0-9]{32}$/u.test(interactionId)) {
      fail('INVALID_GALLERY_INTERACTION_ID', '图库交互编号无效');
    }
    const result = await request(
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
  },

  async getBrowseMaintenanceStatus({ projectId: requestedProjectId, signal = NO_ABORT_SIGNAL }) {
    const id = projectId(requestedProjectId);
    const status = await request(
      `/api/projects/${encodeURIComponent(id)}/gallery/browse/maintenance`,
      { method: 'GET', signal },
      validateBrowseMaintenanceStatus,
      '读取图库同步状态'
    );
    if (status.projectId !== id) fail('PROJECT_MISMATCH', '图库同步状态不属于当前项目');
    return status;
  },

  async listStyles({ projectId: requestedProjectId, signal = NO_ABORT_SIGNAL }) {
    const id = projectId(requestedProjectId);
    const catalog = await request(`/api/projects/${encodeURIComponent(id)}/gallery/styles`,
      { method: 'GET', signal }, validateStyleCatalog, '读取图库造型');
    if (catalog.projectId !== id) fail('PROJECT_MISMATCH', '图库造型不属于当前项目');
    return catalog;
  },

  async getState({ projectId: requestedProjectId, signal = NO_ABORT_SIGNAL }) {
    const id = projectId(requestedProjectId);
    const state = await request(
      `/api/projects/${encodeURIComponent(id)}/gallery`,
      { method: 'GET', signal },
      validateState,
      '读取图库'
    );
    if (state.projectId !== id) fail('PROJECT_MISMATCH', '图库状态不属于当前项目');
    return state;
  },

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
    const page = await request(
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
});
