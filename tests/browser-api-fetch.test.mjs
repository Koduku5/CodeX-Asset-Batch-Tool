import assert from 'node:assert/strict';
import test from 'node:test';

const moduleUrl = new URL('../src/ui/services/browser-api-fetch.mjs', import.meta.url);

test('browser API fetch adds the per-process capability only from the served document', async () => {
  const originalFetch = globalThis.fetch;
  const originalDocument = globalThis.document;
  const originalLocation = globalThis.location;
  const requests = [];
  globalThis.fetch = async (input, init) => {
    requests.push({ input, init });
    return new Response('{}');
  };
  globalThis.document = {
    querySelector: () => ({ content: 'a'.repeat(64) })
  };
  globalThis.location = new URL('http://127.0.0.1:4173/gallery');
  try {
    const { browserApiFetch, browserApiResourceUrl } = await import(`${moduleUrl.href}?test=${Date.now()}`);
    await browserApiFetch('/api/projects', { headers: { accept: 'application/json' } });
    const headers = new Headers(requests[0].init.headers);
    assert.equal(headers.get('accept'), 'application/json');
    assert.equal(headers.get('x-ka-browser-token'), 'a'.repeat(64));
    await browserApiFetch('https://example.invalid/api/collect');
    assert.equal(new Headers(requests[1].init?.headers).has('x-ka-browser-token'), false);
    assert.equal(
      browserApiResourceUrl(`/api/projects/project-1/gallery/img-${'b'.repeat(64)}/content`),
      `/api/projects/project-1/gallery/img-${'b'.repeat(64)}/content?_ka_browser_token=${'a'.repeat(64)}`
    );
    for (const resource of [
      `/api/projects/project-1/series-assets/images/image-${'c'.repeat(64)}/content`,
      `/api/projects/project-1/gallery/trash/gallery-delete-${'d'.repeat(32)}/img-${'e'.repeat(64)}/content`,
      `/api/projects/project-1/gallery/revision-references/img-${'f'.repeat(64)}/content`
    ]) {
      assert.equal(
        browserApiResourceUrl(resource),
        `${resource}?_ka_browser_token=${'a'.repeat(64)}`
      );
    }
    assert.equal(browserApiResourceUrl('https://example.invalid/image.png'), 'https://example.invalid/image.png');
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.document = originalDocument;
    globalThis.location = originalLocation;
  }
});
