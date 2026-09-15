import test from 'node:test';
import assert from 'node:assert/strict';
import { lockWorkbenchProduction, writeWorkbenchProduction } from '../src/ui/services/production-workbench-adapter.mjs';

test('production adapter sends explicit generation and isolated complete text saves with optimistic revision', async () => {
  const requests = [];
  const data = { production: { phase: 'editing', revision: 'next' } };
  const options = { operationId: 'operation-1', fetchImpl: async (url, request) => {
    requests.push({ url, method: request.method, body: JSON.parse(request.body) });
    return { ok: true, json: async () => ({ ok: true, data }) };
  } };
  assert.equal(await writeWorkbenchProduction('project/a', 'generate', { expectedRevision: 'r1', text: 'not a generation option' }, options), data);
  await writeWorkbenchProduction('project/a', 'world', { expectedRevision: 'r2', genre: '校园', text: '完整世界观\n最后一段' }, options);
  await writeWorkbenchProduction('project/a', 'asset', { expectedRevision: 'r3', assetKey: 'draft:1', text: '完整说明\n末段' }, options);
  assert.deepEqual(requests, [
    { url: '/api/projects/project%2Fa/production-workbench/production/generate', method: 'POST', body: { expectedRevision: 'r1', operationId: 'operation-1' } },
    { url: '/api/projects/project%2Fa/production-workbench/production/world', method: 'PUT', body: { expectedRevision: 'r2', operationId: 'operation-1', genre: '校园', text: '完整世界观\n最后一段' } },
    { url: '/api/projects/project%2Fa/production-workbench/production/asset', method: 'PUT', body: { expectedRevision: 'r3', operationId: 'operation-1', assetKey: 'draft:1', text: '完整说明\n末段' } },
  ]);
});

test('lock accepts only the matching completed publication and reuses supplied operation identity', async () => {
  const attempt = { expectedRevision: 'saved-content-r1', operationId: 'lock-once' };
  const result = { workbookPath: '/project/assets.xlsx', assetCount: 2, formalAssetsSha256: 'formal', workbookSha256: 'excel' };
  const data = { production: { lock: { state: 'published', operationId: 'lock-once', result } } };
  const requests = [];
  const options = { fetchImpl: async (url, request) => { requests.push({ url, method: request.method, body: JSON.parse(request.body) }); return { ok: true, json: async () => ({ data }) }; } };
  assert.equal(await lockWorkbenchProduction('project/a', attempt, options), data);
  assert.equal(await lockWorkbenchProduction('project/a', attempt, options), data);
  assert.deepEqual(requests[0], requests[1]);
  assert.deepEqual(requests[0], { url: '/api/projects/project%2Fa/production-workbench/production/lock', method: 'POST', body: attempt });
  for (const lock of [{ state: 'publishing', operationId: 'lock-once', result: null }, { state: 'published', operationId: 'another', result }, { state: 'published', operationId: 'lock-once', result: { ...result, workbookSha256: '' } }]) {
    await assert.rejects(lockWorkbenchProduction('p', attempt, { fetchImpl: async () => ({ ok: true, json: async () => ({ data: { production: { lock } } }) }) }), /尚未确认完成/);
  }
});

test('a content conflict stays a failed write with its status and message', async () => {
  await assert.rejects(writeWorkbenchProduction('p', 'asset', { expectedRevision: 'old', assetKey: 'a', text: '手写内容' }, {
    fetchImpl: async () => ({ ok: false, status: 409, json: async () => ({ error: { message: '内容已经变化' } }) }),
  }), { message: '内容已经变化', status: 409 });
});

test('an uncertain save checks the original operation before replaying the same request', async () => {
  const requests = [];
  let writes = 0;
  const data = { kind: 'asset', production: { revision: 'confirmed-r2' }, workspace: { key: 'asset-a' } };
  const result = await writeWorkbenchProduction('p', 'asset',
    { expectedRevision: 'r1', assetKey: 'asset-a', text: '完整长文本' }, {
      operationId: 'stable-save-id', fetchImpl: async (url, request) => {
        requests.push({ url, method: request.method });
        if (request.method === 'GET') return { ok: true, json: async () => ({ data: { completed: true } }) };
        writes += 1;
        if (writes === 1) throw new Error('connection lost after commit');
        return { ok: true, json: async () => ({ data }) };
      }
    });
  assert.equal(result, data);
  assert.deepEqual(requests, [
    { url: '/api/projects/p/production-workbench/production/asset', method: 'PUT' },
    { url: '/api/projects/p/production-workbench/production/operations/stable-save-id', method: 'GET' },
    { url: '/api/projects/p/production-workbench/production/asset', method: 'PUT' }
  ]);
});

test('an unconfirmed save remains retryable with its original operation identity', async () => {
  const error = await writeWorkbenchProduction('p', 'world',
    { expectedRevision: 'r1', genre: '悬疑', text: '输入保留' }, {
      operationId: 'unknown-save-id', fetchImpl: async (_url, request) => {
        if (request.method === 'GET') return { ok: true, json: async () => ({ data: { completed: false } }) };
        throw new Error('connection lost');
      }
    }).catch(cause => cause);
  assert.equal(error.outcomeUnknown, true);
  assert.equal(error.operationId, 'unknown-save-id');
});
