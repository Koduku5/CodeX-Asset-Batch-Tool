import assert from 'node:assert/strict';
import test from 'node:test';

import { ExternalAssetRegistrationServiceError } from '../src/server/external-asset-registration-service.mjs';
import { GalleryApiExecutionError } from '../src/server/gallery-api-client.mjs';
import { toPublicHttpError } from '../src/server/public-http-error.mjs';
import { handleGalleryGenerationConfigApiRoute } from '../src/server/routes/api/gallery-generation-config-api-route.mjs';
import { HttpError } from '../src/server/server-http.mjs';

test('public HTTP error policy accepts only registered error sources', () => {
  const explicit = new HttpError(405, 'METHOD_NOT_ALLOWED', 'method rejected', { allow: 'GET' });
  assert.equal(toPublicHttpError(explicit), explicit);

  const gallery = toPublicHttpError(new GalleryApiExecutionError(
    'API_RECONNECT_REQUIRED',
    '请重新连接',
    401
  ));
  assert.equal(gallery.status, 401);
  assert.equal(gallery.code, 'API_RECONNECT_REQUIRED');
  assert.equal(gallery.message, '请重新连接');

  assert.equal(toPublicHttpError(new Error('private path C:\\secret')), null);
  assert.equal(toPublicHttpError({ status: 400, code: 'LOOKS_PUBLIC', message: 'not trusted' }), null);
});

test('public HTTP error policy sanitizes workbook validation details', () => {
  const mapped = toPublicHttpError(new ExternalAssetRegistrationServiceError(
    'EXTERNAL_ASSET_WORKBOOK_INVALID',
    '资产表校验失败',
    {
      status: 422,
      details: [
        {
          sheetName: '角色',
          rowNumber: 3,
          field: '资产ID',
          reason: '格式无效',
          privatePath: 'C:\\private\\workbook.xlsx'
        },
        { invalid: true }
      ]
    }
  ));

  assert.equal(mapped.status, 422);
  assert.deepEqual(mapped.details, [{
    sheetName: '角色',
    rowNumber: 3,
    field: '资产ID',
    reason: '格式无效'
  }]);
});

test('malformed registered errors fail closed', () => {
  const malformed = new GalleryApiExecutionError('api-error', 'bad status', 200);
  assert.equal(toPublicHttpError(malformed), null);
});

test('gallery generation configuration does not promote arbitrary internal errors', async () => {
  const internal = Object.assign(new Error('private configuration path failed'), {
    status: 400,
    code: 'LOOKS_PUBLIC'
  });
  const invocation = handleGalleryGenerationConfigApiRoute({
    request: { method: 'GET' },
    response: {},
    pathname: '/api/projects/project-a/generation-backend',
    services: {
      ensureReady: async () => {},
      galleryGenerationConfig: { get: async () => { throw internal; } }
    },
    context: {
      HttpError,
      requireMethod: () => {},
      requireEmptyBody: async () => {},
      readJsonBody: async () => ({}),
      sendJson: () => assert.fail('an internal failure must not produce a success response')
    }
  });

  await assert.rejects(invocation, (error) => error === internal);
  assert.equal(toPublicHttpError(internal), null);
});
