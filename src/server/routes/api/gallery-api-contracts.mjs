import { isGalleryRequestId } from '../../../shared/gallery-batch-contract.mjs';
import { randomUUID } from 'node:crypto';

export const GALLERY_PATH = /^\/api\/projects\/([^/]+)\/gallery(?:\/(.*))?$/u;
export const isGalleryApiPath = (pathname) => GALLERY_PATH.test(pathname);
export const IMAGE_ID = 'img-[a-f0-9]{64}';
export const IMAGE_GROUP_ID = 'grp-[a-f0-9]{64}';
export const REVISION_BATCH_ID = 'rev-batch-[a-f0-9]{32}';
export const EXTERNAL_ASSET_ID = 'external-[a-f0-9]{32}';
export const DELETION_ID = 'gallery-delete-[a-f0-9]{32}';

export const requireGalleryRequestId = (value, HttpError) => {
  if (!isGalleryRequestId(value)) {
    throw new HttpError(400, 'INVALID_GALLERY_REQUEST_ID', '图库请求编号必须为 32 位小写十六进制');
  }
  return value;
};

export const galleryInteractionId = (request, HttpError) => {
  const value = request.headers?.['x-ka-gallery-interaction-id'];
  if (value === undefined) return randomUUID().replaceAll('-', '');
  if (typeof value !== 'string' || !/^[a-f0-9]{32}$/u.test(value)) {
    throw new HttpError(400, 'INVALID_GALLERY_INTERACTION_ID', '图库交互编号无效');
  }
  return value;
};

export const parseBrowseQuery = (request, pathname, HttpError) => {
  const url = new URL(String(request.url || pathname), 'http://127.0.0.1');
  const allowed = new Set([
    'limit', 'offset', 'query', 'types', 'generation', 'view', 'entityId'
  ]);
  for (const key of url.searchParams.keys()) {
    if (!allowed.has(key) || url.searchParams.getAll(key).length > 1) {
      throw new HttpError(400, 'INVALID_GALLERY_QUERY', '图库浏览查询参数无效');
    }
  }
  const generation = url.searchParams.get('generation');
  const view = url.searchParams.get('view');
  const entityId = url.searchParams.get('entityId');
  if (generation !== null && !/^[a-f0-9]{64}$/u.test(generation)) {
    throw new HttpError(400, 'INVALID_GALLERY_QUERY', '图库浏览 generation 无效');
  }
  if (view !== null && !['styles', 'entities'].includes(view)) {
    throw new HttpError(400, 'INVALID_GALLERY_QUERY', '图库浏览视图无效');
  }
  if (entityId !== null && (!entityId || entityId.length > 256 || entityId.includes('\0'))) {
    throw new HttpError(400, 'INVALID_GALLERY_QUERY', '图库浏览主体编号无效');
  }
  if (view === 'entities' && entityId !== null) {
    throw new HttpError(400, 'INVALID_GALLERY_QUERY', '主体目录不能同时限定主体编号');
  }
  return {
    ...(url.searchParams.has('limit') ? { limit: url.searchParams.get('limit') } : {}),
    ...(url.searchParams.has('offset') ? { offset: url.searchParams.get('offset') } : {}),
    ...(url.searchParams.has('query') ? { query: url.searchParams.get('query') } : {}),
    ...(url.searchParams.has('types') ? {
      types: url.searchParams.get('types') ? url.searchParams.get('types').split(',') : []
    } : {}),
    ...(view !== null ? { view } : {}),
    ...(entityId !== null ? { entityId } : {}),
    ...(generation !== null ? { expectedGeneration: generation } : {})
  };
};

export const parseListQuery = (request, pathname, HttpError) => {
  const url = new URL(String(request.url || pathname), 'http://127.0.0.1');
  const allowed = new Set(['limit', 'offset', 'query', 'types', 'refresh', 'generation']);
  for (const key of url.searchParams.keys()) {
    if (!allowed.has(key)) throw new HttpError(400, 'INVALID_GALLERY_QUERY', `未知图库查询参数：${key}`);
  }
  const single = (key) => {
    const values = url.searchParams.getAll(key);
    if (values.length > 1) {
      throw new HttpError(400, 'INVALID_GALLERY_QUERY', `图库查询参数 ${key} 不得重复`);
    }
    return values[0];
  };
  const limit = single('limit');
  const offset = single('offset');
  const query = single('query');
  const typesValue = single('types');
  const refreshValue = single('refresh');
  const generation = single('generation');
  if (refreshValue !== undefined && !['0', '1'].includes(refreshValue)) {
    throw new HttpError(400, 'INVALID_GALLERY_QUERY', '图库 refresh 参数无效');
  }
  if (generation !== undefined && !/^[a-f0-9]{64}$/u.test(generation)) {
    throw new HttpError(400, 'INVALID_GALLERY_QUERY', '图库资产 generation 无效');
  }
  return {
    ...(limit !== undefined ? { limit } : {}),
    ...(offset !== undefined ? { offset } : {}),
    ...(query !== undefined ? { query } : {}),
    ...(typesValue !== undefined ? { types: typesValue ? typesValue.split(',') : [] } : {}),
    ...(refreshValue !== undefined ? { refresh: refreshValue === '1' } : {}),
    ...(generation !== undefined ? { expectedGeneration: generation } : {})
  };
};

export const sendImmutableImage = (request, response, image, contentType) => {
  if (request.headers['if-none-match'] === image.etag) {
    response.writeHead(304, {
      etag: image.etag,
      'cache-control': 'private, max-age=31536000, immutable'
    });
    response.end();
    return;
  }
  response.writeHead(200, {
    'content-type': contentType,
    'content-length': image.bytes.length,
    'cache-control': 'private, max-age=31536000, immutable',
    etag: image.etag,
    ...(image.lastModified ? { 'last-modified': image.lastModified } : {}),
    'x-content-type-options': 'nosniff',
    'content-disposition': 'inline'
  });
  response.end(request.method === 'HEAD' ? undefined : image.bytes);
};

export const sendImmutablePng = (request, response, image) => (
  sendImmutableImage(request, response, image, 'image/png')
);

export const parseVersionPageQuery = (request, pathname, HttpError) => {
  const url = new URL(String(request.url || pathname), 'http://127.0.0.1');
  for (const key of url.searchParams.keys()) {
    if (!['limit', 'offset', 'generation'].includes(key) || url.searchParams.getAll(key).length > 1) {
      throw new HttpError(400, 'INVALID_GALLERY_QUERY', '图库版本分页参数无效');
    }
  }
  const generation = url.searchParams.get('generation');
  if (generation !== null && !/^[a-f0-9]{64}$/u.test(generation)) {
    throw new HttpError(400, 'INVALID_GALLERY_QUERY', '图库版本 generation 无效');
  }
  return {
    ...(url.searchParams.has('limit') ? { limit: url.searchParams.get('limit') } : {}),
    ...(url.searchParams.has('offset') ? { offset: url.searchParams.get('offset') } : {}),
    ...(generation !== null ? { expectedGeneration: generation } : {})
  };
};

export const parseImportTargetsQuery = (request, pathname, HttpError) => {
  const url = new URL(String(request.url || pathname), 'http://127.0.0.1');
  const allowed = new Set(['limit', 'offset', 'query', 'assetType', 'generation']);
  for (const key of url.searchParams.keys()) {
    if (!allowed.has(key) || url.searchParams.getAll(key).length > 1) {
      throw new HttpError(400, 'INVALID_GALLERY_IMPORT_TARGET_QUERY', '图库绑定目标查询参数无效');
    }
  }
  const generation = url.searchParams.get('generation');
  if (generation !== null && !/^[a-f0-9]{64}$/u.test(generation)) {
    throw new HttpError(400, 'INVALID_GALLERY_IMPORT_TARGET_QUERY', '图库绑定目标 generation 无效');
  }
  return {
    ...(url.searchParams.has('limit') ? { limit: url.searchParams.get('limit') } : {}),
    ...(url.searchParams.has('offset') ? { offset: url.searchParams.get('offset') } : {}),
    ...(url.searchParams.has('query') ? { query: url.searchParams.get('query') } : {}),
    ...(url.searchParams.has('assetType') ? { assetType: url.searchParams.get('assetType') } : {}),
    ...(generation !== null ? { expectedGeneration: generation } : {})
  };
};

export const decodeImportHeader = (request, key, HttpError, { required = false } = {}) => {
  const raw = request.headers[key];
  if (raw === undefined && !required) return undefined;
  if (typeof raw !== 'string' || !raw || raw.length > 1024) {
    throw new HttpError(400, 'INVALID_GALLERY_IMPORT_HEADER', `图库导入请求头 ${key} 无效`);
  }
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new HttpError(400, 'INVALID_GALLERY_IMPORT_HEADER', `图库导入请求头 ${key} 编码无效`);
  }
};
