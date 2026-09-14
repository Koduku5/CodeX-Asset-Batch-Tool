import { randomBytes } from 'node:crypto';

import { HttpError, constantTimeTextEqual } from './server-http.mjs';

export const BROWSER_CAPABILITY_HEADER = 'x-ka-browser-token';

const TOKEN_PATTERN = /^[A-Za-z0-9_-]+$/u;
const CAPABILITY_QUERY = '_ka_browser_token';
const API_RESOURCE_PATH = /^\/api\/projects\/[A-Za-z0-9_-]{1,64}\/(?:references\/ref-[a-f0-9]{64}\/content|gallery\/img-[a-f0-9]{64}\/(?:content|thumbnail|preview)|series-assets\/images\/image-[a-f0-9]{64}\/content|gallery\/trash\/gallery-delete-[a-f0-9]{32}\/img-[a-f0-9]{64}\/content|gallery\/revision-references\/img-[a-f0-9]{64}\/content)$/u;

const normalizeAllowedOrigin = (value) => {
  if (value === undefined || value === null || value === '') return null;
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new TypeError('browserAllowedOrigin 必须是有效的 http://127.0.0.1:<port> 来源');
  }
  if (parsed.protocol !== 'http:'
    || parsed.hostname !== '127.0.0.1'
    || !parsed.port
    || parsed.origin !== value) {
    throw new TypeError('browserAllowedOrigin 必须是精确的 http://127.0.0.1:<port> 来源');
  }
  return parsed.origin;
};

const serviceOriginForRequest = (request) => {
  const port = request.socket?.localPort;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return `http://127.0.0.1:${port}`;
};

const sourceOriginForRequest = (request) => {
  if (typeof request.headers.origin === 'string') return request.headers.origin;
  if (typeof request.headers.referer !== 'string') return null;
  try {
    return new URL(request.headers.referer).origin;
  } catch {
    return null;
  }
};

const resourceTokenForRequest = (request, pathname, serviceOrigin) => {
  if ((request.method !== 'GET' && request.method !== 'HEAD')
    || !API_RESOURCE_PATH.test(pathname)) return null;
  try {
    return new URL(request.url, serviceOrigin).searchParams.get(CAPABILITY_QUERY);
  } catch {
    return null;
  }
};

export const createBrowserCapabilityToken = () => randomBytes(32).toString('base64url');

export const createBrowserSessionSecurity = (options = {}) => {
  const enabled = options.browserMode === true && options.desktopMode !== true;
  if (!enabled) return Object.freeze({ enabled: false });
  const capabilityToken = typeof options.browserCapabilityToken === 'string'
    ? options.browserCapabilityToken
    : '';
  if (Buffer.byteLength(capabilityToken, 'utf8') < 32
    || Buffer.byteLength(capabilityToken, 'utf8') > 256
    || !TOKEN_PATTERN.test(capabilityToken)) {
    throw new TypeError('browserMode 需要 32 至 256 字节的 base64url capability token');
  }
  return Object.freeze({
    enabled: true,
    capabilityToken,
    allowedOrigin: normalizeAllowedOrigin(options.browserAllowedOrigin)
  });
};

export const validateBrowserSessionRequest = (request, pathname, security) => {
  if (!security.enabled) return;
  const serviceOrigin = serviceOriginForRequest(request);
  if (!serviceOrigin) {
    throw new HttpError(503, 'BROWSER_ORIGIN_UNAVAILABLE', 'Web 服务尚未完成本地端口绑定');
  }
  if (!constantTimeTextEqual(request.headers.host, new URL(serviceOrigin).host)) {
    throw new HttpError(403, 'INVALID_BROWSER_HOST', 'Web 服务拒绝了无效的本地主机标识');
  }
  if (!pathname.startsWith('/api/')) return;

  const expectedOrigin = security.allowedOrigin ?? serviceOrigin;
  const sourceOrigin = sourceOriginForRequest(request);
  if (!sourceOrigin) {
    throw new HttpError(403, 'BROWSER_ORIGIN_REQUIRED', 'Web 服务需要有效的本地请求来源');
  }
  if (!constantTimeTextEqual(sourceOrigin, expectedOrigin)) {
    throw new HttpError(403, 'INVALID_BROWSER_ORIGIN', 'Web 服务拒绝了跨来源请求');
  }
  const headerToken = request.headers[BROWSER_CAPABILITY_HEADER];
  const resourceToken = resourceTokenForRequest(request, pathname, serviceOrigin);
  if (!constantTimeTextEqual(headerToken, security.capabilityToken)
    && !constantTimeTextEqual(resourceToken, security.capabilityToken)) {
    throw new HttpError(401, 'BROWSER_TOKEN_REQUIRED', 'Web 服务需要有效的本地会话令牌');
  }
};
