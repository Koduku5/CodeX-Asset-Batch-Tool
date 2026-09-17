import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { validatePngBytes } from '../engine/scripts/lib/pipeline-runtime/image-validation.mjs';
import { inspectPng } from '../src/server/gallery/png.mjs';

const fixture = JSON.parse(await readFile(
  new URL('./fixtures/png-validation-cases.json', import.meta.url),
  'utf8'
));

test('JavaScript authority and Gallery adapter agree on the shared PNG conformance corpus', () => {
  assert.equal(fixture.version, 1);
  assert.equal(new Set(fixture.cases.map(({ name }) => name)).size, fixture.cases.length);
  for (const sample of fixture.cases) {
    const bytes = Buffer.from(sample.base64, 'base64');
    assert.equal(validatePngBytes(bytes), sample.valid, `${sample.name}: JavaScript authority`);
    if (sample.valid) {
      const snapshot = inspectPng(bytes, { label: `${sample.name} ` });
      assert.equal(snapshot.size, bytes.length, `${sample.name}: Gallery size`);
      assert.equal(snapshot.width, 1, `${sample.name}: Gallery width`);
      assert.equal(snapshot.height, 1, `${sample.name}: Gallery height`);
    } else {
      assert.throws(
        () => inspectPng(bytes, { label: `${sample.name} ` }),
        (error) => error?.code === 'INVALID_GALLERY_IMAGE',
        `${sample.name}: Gallery rejection`
      );
    }
  }
});
