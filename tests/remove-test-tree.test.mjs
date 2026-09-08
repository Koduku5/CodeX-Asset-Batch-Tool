import assert from 'node:assert/strict';
import test from 'node:test';
import { removeTestTree } from './fixtures/remove-test-tree.mjs';

test('an inaccessible nested fixture surfaces the original error within one root retry budget', async () => {
  const error = Object.assign(new Error('EPERM: scandir nested publish-candidate'), {
    code: 'EPERM', syscall: 'scandir', path: 'fixture/cache/gallery/blobs/43/candidate',
  });
  const calls = [], waits = [];
  await assert.rejects(removeTestTree('fixture', { recursive: true, force: true }, {
    platform: 'win32',
    remove: async (path, options) => { calls.push({ path, options }); throw error; },
    wait: async (ms) => { waits.push(ms); },
  }), (actual) => actual === error);
  assert.equal(calls.length, 11);
  assert.ok(calls.every(({ path, options }) => path === 'fixture' && options.recursive && options.maxRetries === 0));
  assert.equal(waits.reduce((sum, ms) => sum + ms, 0), 5500);
});

test('fixture cleanup still retries a transient Windows handle and does not swallow other errors', async () => {
  let calls = 0;
  await removeTestTree('fixture', { recursive: true, force: true }, {
    platform: 'win32', wait: async () => {}, remove: async () => {
      if (++calls < 3) throw Object.assign(new Error('busy'), { code: 'EPERM' });
    },
  });
  assert.equal(calls, 3);
  await assert.rejects(removeTestTree('fixture', { recursive: true }, {
    platform: 'win32', wait: async () => assert.fail('unexpected retry'),
    remove: async () => { throw Object.assign(new Error('I/O failure'), { code: 'EIO' }); },
  }), { code: 'EIO' });
});
