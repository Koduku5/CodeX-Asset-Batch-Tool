import { envelope, fail } from './gallery-adapter-contracts.mjs';

export const requestGallery = async (
  { fetchImpl, baseUrl }, pathname, init, validator, label
) => {
  if (typeof fetchImpl !== 'function') fail('CAPABILITY_UNAVAILABLE', '图库接口不可用');
  let response;
  const { retryNetwork = false, ...requestInit } = init;
  for (let attempt = 0; attempt < (retryNetwork ? 2 : 1); attempt += 1) {
    try {
      response = await fetchImpl(`${baseUrl}${pathname}`, {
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
  try { payload = await response.json(); } catch (error) {
    fail('INVALID_RESPONSE', `${label}未返回有效 JSON`, error);
  }
  if (!response.ok) {
    fail(payload?.error?.code || 'HTTP_ERROR', payload?.error?.message || `${label}失败`);
  }
  return envelope(payload, validator, label);
};
