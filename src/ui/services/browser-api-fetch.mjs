const CAPABILITY_META_NAME = 'ka-browser-capability';
const CAPABILITY_HEADER = 'x-ka-browser-token';
const CAPABILITY_QUERY = '_ka_browser_token';
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,256}$/u;
const nativeFetch = globalThis.fetch?.bind(globalThis);

const configuredToken = () => {
  if (typeof document !== 'object') return null;
  const value = document.querySelector(`meta[name="${CAPABILITY_META_NAME}"]`)?.content ?? '';
  return TOKEN_PATTERN.test(value) ? value : null;
};

const isSameOriginApiRequest = (input) => {
  if (typeof location !== 'object') return false;
  try {
    const value = typeof Request === 'function' && input instanceof Request ? input.url : input;
    const url = new URL(value, location.href);
    return url.origin === location.origin && url.pathname.startsWith('/api/');
  } catch {
    return false;
  }
};

/** @param {RequestInfo | URL} input @param {RequestInit} [init] */
export const browserApiFetch = (input, init = undefined) => {
  if (typeof nativeFetch !== 'function') throw new TypeError('fetch is unavailable');
  const token = configuredToken();
  if (!token || !isSameOriginApiRequest(input)) return nativeFetch(input, init);
  const requestHeaders = typeof Request === 'function' && input instanceof Request
    ? input.headers
    : undefined;
  const headers = new Headers(init?.headers ?? requestHeaders);
  headers.set(CAPABILITY_HEADER, token);
  return nativeFetch(input, { ...init, headers });
};

export const browserApiResourceUrl = (input) => {
  const token = configuredToken();
  if (!token || !isSameOriginApiRequest(input)) return input;
  const url = new URL(input, location.href);
  url.searchParams.set(CAPABILITY_QUERY, token);
  return String(input).startsWith('/') ? `${url.pathname}${url.search}${url.hash}` : url.href;
};
