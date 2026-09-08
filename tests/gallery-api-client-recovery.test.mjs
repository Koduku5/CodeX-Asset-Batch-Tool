import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createGalleryApiClient } from '../src/server/gallery-api-client.mjs';
import { png } from './support/gallery-product-fixture.mjs';

const snapshot = { baseUrl: 'https://canvas.example.test', modelId: 'explicit-model', remoteProjectId: 'explicit-project', imageSize: '2K' };
const session = { baseUrl: snapshot.baseUrl, token: 'session-token' };
const reference = { bytes: png, sha256: createHash('sha256').update(png).digest('hex') };
const json = (value) => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });

test('lost submit acknowledgement recovers the persisted request id without sending a second generation', async () => {
  let checkpoint = {}; const posts = []; const polls = []; let uploads = 0;
  const client = createGalleryApiClient({ fetchImpl: async (url, init) => {
    const path = new URL(url).pathname;
    if (path === '/api/v1/images/upload') { uploads++; return json({ url: '/reference.png' }); }
    if (path === '/api/v1/ai/image-gen') { posts.push(JSON.parse(init.body)); throw new Error('connection closed after remote acceptance'); }
    if (path.startsWith('/api/v1/ai/task-result/')) { polls.push(path); return json({ status: 'completed', images: ['/result.png'] }); }
    if (path === '/result.png') return new Response(png, { headers: { 'content-type': 'image/png' } });
    throw new Error('unexpected request');
  } });
  const execute = () => client.execute({ session, snapshot, reference, executionId: 'stable-image:1', prompt: '三视图明确处理指令',
    aspectRatio: '16:9', checkpoint, saveCheckpoint: async (value) => { checkpoint = structuredClone(value); } });
  await assert.rejects(execute(), /connection closed/u);
  assert.equal(checkpoint.phase, 'submitting'); assert.equal(checkpoint.taskId, posts[0].request_id);
  const result = await execute();
  assert.equal(posts.length, 1); assert.equal(uploads, 1);
  assert.ok(polls[0].endsWith(posts[0].request_id));
  assert.equal(result.remoteTaskId, posts[0].request_id); assert.deepEqual(result.bytes, png);
  assert.equal(posts[0].model_id, 'explicit-model');
});

test('invalid source bytes and unrelated result origins never become an API gallery result', async () => {
  const paths = [];
  const client = createGalleryApiClient({ fetchImpl: async (url) => {
    paths.push(new URL(url).pathname);
    if (paths.at(-1) === '/api/v1/images/upload') return json({ url: '/reference.png' });
    if (paths.at(-1) === '/api/v1/ai/image-gen') return json({ task_id: 'task' });
    if (paths.at(-1) === '/api/v1/ai/task-result/task') return json({ status: 'completed', images: ['https://unrelated.example.test/result.png'] });
    throw new Error('must not fetch an unrelated result');
  } });
  const input = { session, snapshot, reference, executionId: 'stable-image:1', prompt: '已保存指令', aspectRatio: '1:1', saveCheckpoint: async () => {} };
  await assert.rejects(client.execute({ ...input, reference: { ...reference, sha256: '0'.repeat(64) } }), { code: 'API_REFERENCE_INVALID' });
  assert.equal(paths.length, 0);
  await assert.rejects(client.execute(input), { code: 'API_RESULT_INVALID' });
  assert.equal(paths.length, 3);
});
