import { browserApiResourceUrl } from './browser-api-fetch.mjs';
import { createGalleryLifecycleOperations } from './gallery-lifecycle-adapter.mjs';
import { createGalleryBrowseOperations } from './gallery-browse-adapter.mjs';
import { createGalleryImageReadOperations } from './gallery-image-read-adapter.mjs';
import { createGalleryRevisionOperations } from './gallery-revision-adapter.mjs';
import { requestGallery } from './gallery-request.mjs';
export { GalleryAdapterError } from './gallery-adapter-contracts.mjs';
const installOperations = (target, ...groups) => Object.entries(Object.assign({}, ...groups)).forEach(([name, value]) => Object.defineProperty(target, name, { value, writable: true, configurable: true, enumerable: false }));

const GalleryAdapterImplementation = class GalleryAdapter {
  constructor({
    bridge = globalThis.kaDesktopBridge ?? null,
    fetchImpl = globalThis.fetch?.bind(globalThis),
    baseUrl = ''
  } = {}) {
    this.bridge = bridge;
    this.fetchImpl = fetchImpl;
    this.baseUrl = String(baseUrl || '').replace(/\/+$/u, '');
    const request = this.#request.bind(this);
    const resourceUrl = (pathname) => browserApiResourceUrl(`${this.baseUrl}${pathname}`);
    installOperations(
      this,
      createGalleryBrowseOperations({ request }),
      createGalleryImageReadOperations({ request, resourceUrl }),
      createGalleryLifecycleOperations({ request, resourceUrl }),
      createGalleryRevisionOperations({ request, referenceResourceUrl: browserApiResourceUrl })
    );
  }

  #request(pathname, init, validator, label) {
    return requestGallery(
      { fetchImpl: this.fetchImpl, baseUrl: this.baseUrl },
      pathname,
      init,
      validator,
      label
    );
  }

};
/** @type {new (options?: ConstructorParameters<typeof GalleryAdapterImplementation>[0]) => GalleryAdapterImplementation & ReturnType<typeof createGalleryBrowseOperations> & ReturnType<typeof createGalleryImageReadOperations> & ReturnType<typeof createGalleryLifecycleOperations> & ReturnType<typeof createGalleryRevisionOperations>} */
export const GalleryAdapter = /** @type {any} */ (GalleryAdapterImplementation);
