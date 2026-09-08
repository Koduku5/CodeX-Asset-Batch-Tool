// This fetch scope lives only in the demo document; returning home reloads the page.
const nativeFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input, location.href);
  if (url.origin !== location.origin) throw new Error('演示不允许外部请求');
  if (url.pathname.startsWith('/api/')) url.pathname = `/__demo${url.pathname}`;
  if (!url.pathname.startsWith('/__demo/api/')) throw new Error('演示请求必须使用隔离接口');
  return nativeFetch(input instanceof Request ? new Request(url, input) : url, init);
};
await import('./entry.tsx');
