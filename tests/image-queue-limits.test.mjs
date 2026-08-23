import assert from 'node:assert/strict';
import test from 'node:test';

import {
  MAX_IMAGE_QUEUE_BYTES,
  assertImageQueueByteSize,
  imageQueueJsonByteLength
} from '../engine/scripts/lib/image_queue_limits.mjs';

test('image queue byte contract accepts bounded JSON and rejects oversized serialized state', () => {
  const bounded = { version: 4, items: [{ prompt: 'ok' }] };
  assert.equal(assertImageQueueByteSize(bounded), imageQueueJsonByteLength(bounded));

  const oversized = { version: 4, items: [{ prompt: 'x'.repeat(MAX_IMAGE_QUEUE_BYTES) }] };
  assert.throws(
    () => assertImageQueueByteSize(oversized),
    (error) => error.code === 'IMAGE_QUEUE_TOO_LARGE' && /64 MiB/u.test(error.message)
  );
});
