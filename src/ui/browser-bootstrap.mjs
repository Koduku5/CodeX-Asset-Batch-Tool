import { browserApiFetch } from './services/browser-api-fetch.mjs';

if (!globalThis.kaDesktopBridge) {
  Object.defineProperty(globalThis, 'fetch', {
    value: browserApiFetch,
    configurable: false,
    enumerable: false,
    writable: false,
  });
}
