import assert from 'node:assert/strict';
import test from 'node:test';

const moduleUrl = new URL('../src/ui/services/validation-image-preview.mjs', import.meta.url);

for (const outcome of ['loaded', 'corrupt', 'zero-size', 'silent']) {
  test(`test-image preview validates ${outcome} before transferring URL ownership`, async () => {
    const { loadValidationImagePreview } = await import(moduleUrl.href);
    const revoked = [];
    let image;
    class TestImage {
      naturalWidth = outcome === 'zero-size' ? 0 : 96;
      naturalHeight = outcome === 'zero-size' ? 0 : 64;
      constructor() { image = this; }
      set src(value) {
        if (!value || outcome === 'silent') return;
        queueMicrotask(() => outcome === 'corrupt' ? this.onerror?.() : this.onload?.());
      }
    }
    const pending = loadValidationImagePreview({ name: 'test.png' }, {
      ImageType: TestImage, urls: { createObjectURL: () => 'blob:new', revokeObjectURL: (url) => revoked.push(url) },
      timeoutMs: 20,
    });
    if (outcome === 'loaded') {
      assert.deepEqual(await pending, { url: 'blob:new', name: 'test.png' });
      assert.deepEqual(revoked, [], 'a successful caller owns its preview URL');
    } else {
      await assert.rejects(pending, /图片|超时/u);
      assert.deepEqual(revoked, ['blob:new'], 'unsuccessful URL is released exactly once');
    }
    assert.equal(image.onload, null);
    assert.equal(image.onerror, null);
  });
}
