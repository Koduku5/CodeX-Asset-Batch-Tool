import {
  IMAGE_GROUP_ID,
  IMAGE_ID,
  fail,
  projectId,
  requestedAssetId,
  requestedId,
  validateImageDetail,
  validateImageGroupCurrentVersion,
  validateImageGroupDetail,
  validateImageGroupHistoryPage,
  validateImageGroupList,
  validateVersionPage
} from './gallery-adapter-contracts.mjs';

const NO_ABORT_SIGNAL = /** @type {AbortSignal | undefined} */ (undefined);

export const createGalleryImageReadOperations = ({ request, resourceUrl }) => Object.freeze({
  imageUrl({ projectId: requestedProjectId, imageId: requestedImageId }) {
    const id = projectId(requestedProjectId);
    const imageId = requestedId(requestedImageId, '图片编号', 'INVALID_IMAGE_ID', IMAGE_ID);
    return resourceUrl(`/api/projects/${encodeURIComponent(id)}/gallery/${encodeURIComponent(imageId)}/content`);
  },

  thumbnailUrl({ projectId: requestedProjectId, imageId: requestedImageId }) {
    const id = projectId(requestedProjectId);
    const imageId = requestedId(requestedImageId, '图片编号', 'INVALID_IMAGE_ID', IMAGE_ID);
    return resourceUrl(`/api/projects/${encodeURIComponent(id)}/gallery/${encodeURIComponent(imageId)}/thumbnail`);
  },

  previewUrl({ projectId: requestedProjectId, imageId: requestedImageId }) {
    const id = projectId(requestedProjectId);
    const imageId = requestedId(requestedImageId, '图片编号', 'INVALID_IMAGE_ID', IMAGE_ID);
    return resourceUrl(`/api/projects/${encodeURIComponent(id)}/gallery/${encodeURIComponent(imageId)}/preview`);
  },

  async getImageDetail({ projectId: requestedProjectId, imageId: requestedImageId, signal = NO_ABORT_SIGNAL }) {
    const id = projectId(requestedProjectId);
    const imageId = requestedId(requestedImageId, '图片编号', 'INVALID_IMAGE_ID', IMAGE_ID);
    const detail = await request(
      `/api/projects/${encodeURIComponent(id)}/gallery/${encodeURIComponent(imageId)}`,
      { method: 'GET', signal },
      validateImageDetail,
      '读取图片详情'
    );
    if (detail.projectId !== id || detail.imageId !== imageId) fail('PROJECT_MISMATCH', '图片详情与请求不一致');
    return detail;
  },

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
    const page = await request(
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
  },

  async listImageGroups({ projectId: requestedProjectId, assetId, signal = NO_ABORT_SIGNAL }) {
    const id = projectId(requestedProjectId);
    const idOfAsset = requestedAssetId(assetId);
    const result = await request(
      `/api/projects/${encodeURIComponent(id)}/gallery/assets/${encodeURIComponent(idOfAsset)}/groups`,
      { method: 'GET', signal },
      validateImageGroupList,
      '读取图片组列表'
    );
    if (result.projectId !== id || result.assetId !== idOfAsset) {
      fail('PROJECT_MISMATCH', '图片组列表与请求不一致');
    }
    return result;
  },

  async getImageGroup({ projectId: requestedProjectId, groupId: requestedGroupId, signal = NO_ABORT_SIGNAL }) {
    const id = projectId(requestedProjectId);
    const groupId = requestedId(
      requestedGroupId, '图片组编号', 'INVALID_GALLERY_GROUP_ID', IMAGE_GROUP_ID
    );
    const result = await request(
      `/api/projects/${encodeURIComponent(id)}/gallery/groups/${encodeURIComponent(groupId)}`,
      { method: 'GET', signal },
      validateImageGroupDetail,
      '读取图片组详情'
    );
    if (result.projectId !== id || result.groupId !== groupId) {
      fail('PROJECT_MISMATCH', '图片组详情与请求不一致');
    }
    return result;
  },

  async getImageGroupCurrentVersion({ projectId: requestedProjectId, groupId: requestedGroupId, signal = NO_ABORT_SIGNAL }) {
    const id = projectId(requestedProjectId);
    const groupId = requestedId(
      requestedGroupId, '图片组编号', 'INVALID_GALLERY_GROUP_ID', IMAGE_GROUP_ID
    );
    const result = await request(
      `/api/projects/${encodeURIComponent(id)}/gallery/groups/${encodeURIComponent(groupId)}/current`,
      { method: 'GET', signal },
      validateImageGroupCurrentVersion,
      '读取图片组当前版本'
    );
    if (result.projectId !== id || result.groupId !== groupId) {
      fail('PROJECT_MISMATCH', '图片组当前版本与请求不一致');
    }
    return result;
  },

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
    const result = await request(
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
});
