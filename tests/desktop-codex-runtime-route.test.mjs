import assert from 'node:assert/strict';
import test from 'node:test';

import { CodexAppServerStatusError } from '../src/server/codex-app-server-status.mjs';
import { toPublicHttpError } from '../src/server/public-http-error.mjs';
import { createCodexRuntimeRouteHandler } from '../src/server/routes/desktop/codex-runtime-routes.mjs';
import { HttpError } from '../src/server/server-http.mjs';

const exactRequestKeys = (value, keys) => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).length !== keys.length
    || keys.some((key) => !Object.hasOwn(value, key))) {
    throw new HttpError(400, 'INVALID_REQUEST', 'request shape invalid');
  }
  return value;
};

const makeHandler = () => createCodexRuntimeRouteHandler({
  CodexAppServerStatusError,
  HttpError,
  exactRequestKeys,
  readJsonBody: async (request, maximumBytes) => {
    assert.equal(maximumBytes, 64 * 1024);
    return request.body;
  },
  requireMethod: (request, method) => {
    if (request.method !== method) throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'wrong method');
  },
  sendJson: (response, status, body) => Object.assign(response, { status, body })
});

test('native runtime refresh forwards only the encoded manifest and returns a safe state', async () => {
  const calls = [];
  const response = {};
  const handled = await makeHandler()(
    { method: 'POST', body: { manifestBase64: 'eyJ2ZXJzaW9uIjoxfQ==' } },
    response,
    '/desktop/codex-agent/runtime-candidates',
    {
      codexAppServerManager: {
        refreshCandidates: async (encoded) => {
          calls.push(encoded);
          return { state: 'runtime_switch_pending', cli: { path: 'must-not-leak' } };
        }
      }
    },
    () => calls.push('authorized'),
    { nativeCapabilityToken: 'native' }
  );
  assert.equal(handled, true);
  assert.deepEqual(calls, ['authorized', 'eyJ2ZXJzaW9uIjoxfQ==']);
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, {
    ok: true,
    data: { refreshed: true, state: 'runtime_switch_pending' }
  });
});

test('runtime refresh rejects non-exact input before calling the manager', async () => {
  let called = false;
  await assert.rejects(
    () => makeHandler()(
      { method: 'POST', body: { manifestBase64: 'AA==', candidates: [] } },
      {},
      '/desktop/codex-agent/runtime-candidates',
      { codexAppServerManager: { refreshCandidates: async () => { called = true; } } },
      () => {},
      {}
    ),
    (error) => error instanceof HttpError && error.status === 400
  );
  assert.equal(called, false);
});

test('runtime refresh maps manager errors without exposing candidate details', async () => {
  await assert.rejects(
    () => makeHandler()(
      { method: 'POST', body: { manifestBase64: 'AA==' } },
      {},
      '/desktop/codex-agent/runtime-candidates',
      {
        codexAppServerManager: {
          refreshCandidates: async () => {
            throw new CodexAppServerStatusError(
              'RUNTIME_MANIFEST_INVALID_BASE64',
              '候选清单无效',
              { status: 400 }
            );
          }
        }
      },
      () => {},
      {}
    ),
    (error) => {
      const publicError = toPublicHttpError(error);
      return publicError instanceof HttpError
        && publicError.status === 400
        && publicError.code === 'RUNTIME_MANIFEST_INVALID_BASE64';
    }
  );
});

test('unrelated paths are ignored without invoking native authorization', async () => {
  let authorized = false;
  const handled = await makeHandler()(
    { method: 'GET' },
    {},
    '/desktop/other',
    {},
    () => { authorized = true; },
    {}
  );
  assert.equal(handled, false);
  assert.equal(authorized, false);
});
