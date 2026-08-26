import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';

import { createDesktopRouteHandler } from '../src/server/routes/desktop-routes.mjs';
import {
  HttpError,
  constantTimeTextEqual,
  requireEmptyBody,
  requireMethod,
  sendJson,
  serviceHttpError
} from '../src/server/server-http.mjs';

const PROJECT_ID = 'project-a';
const BATCH_ID = `rev-batch-${'a'.repeat(32)}`;
const NATIVE_TOKEN = 'native-capability-token-for-gallery-revision-route-tests';

const createRequest = ({ token = NATIVE_TOKEN, body = null, method = 'POST' } = {}) => {
  const request = Readable.from(body === null ? [] : [Buffer.from(body, 'utf8')]);
  request.method = method;
  request.headers = token === null ? {} : { 'x-ka-native-token': token };
  return request;
};

const createResponse = () => {
  const result = { status: null, headers: {}, body: '' };
  return {
    result,
    writeHead(status, headers = {}) {
      result.status = status;
      result.headers = headers;
    },
    end(body = '') {
      result.body += String(body);
    }
  };
};

const createHandler = () => createDesktopRouteHandler({
  HttpError,
  constantTimeTextEqual,
  requireEmptyBody,
  requireMethod,
  sendJson,
  serviceHttpError
});

const endpoint = `/desktop/projects/${PROJECT_ID}/gallery-revisions/${BATCH_ID}/prepare-handoff`;
const fallbackEndpoint = `/desktop/projects/${PROJECT_ID}/gallery-revisions/${BATCH_ID}/dispatch-fallback`;

test('native gallery revision handoff route forwards only the canonical project and batch identifiers', async () => {
  const calls = [];
  const response = createResponse();
  const handoffText = `$ka-imagegen-orchestrator supervisor --ticket "C:\\trusted\\ticket.json"`;
  const workingDirectory = 'C:\\trusted\\skills';
  const lane = 'gallery-revision';
  const dispatchAttemptId = 'a'.repeat(32);
  const dispatchMode = 'managed-controller-mailbox';
  await createHandler()(
    createRequest(),
    response,
    endpoint,
    {
      galleryRevisionHandoffService: {
        createNativeBridgeHandoff: async (input) => {
          calls.push(input);
          return { handoffText, workingDirectory, lane, dispatchAttemptId, dispatchMode };
        }
      }
    },
    { nativeCapabilityToken: NATIVE_TOKEN }
  );

  assert.equal(response.result.status, 200);
  assert.equal(response.result.headers['cache-control'], 'no-store');
  assert.deepEqual(calls, [{ projectId: PROJECT_ID, batchId: BATCH_ID }]);
  assert.deepEqual(JSON.parse(response.result.body), {
    ok: true,
    data: {
      projectId: PROJECT_ID,
      batchId: BATCH_ID,
      lane,
      dispatchAttemptId,
      dispatchMode,
      handoffText,
      workingDirectory
    }
  });
});

test('native gallery revision fallback route durably records clipboard handoff', async () => {
  const calls = [];
  const response = createResponse();
  await createHandler()(
    createRequest(),
    response,
    fallbackEndpoint,
    {
      galleryRevisionSupervisor: {
        markManualHandoff: async (input) => {
          calls.push(input);
          return { status: 'dispatched', reason: 'manual_handoff' };
        }
      }
    },
    { nativeCapabilityToken: NATIVE_TOKEN }
  );

  assert.equal(response.result.status, 200);
  assert.deepEqual(calls, [{ projectId: PROJECT_ID, batchId: BATCH_ID }]);
  assert.deepEqual(JSON.parse(response.result.body), {
    ok: true,
    data: {
      projectId: PROJECT_ID,
      batchId: BATCH_ID,
      status: 'dispatched',
      reason: 'manual_handoff'
    }
  });
});

test('native gallery revision handoff rejects missing and incorrect native capabilities before dispatch', async () => {
  let calls = 0;
  const services = {
    galleryRevisionHandoffService: {
      createNativeBridgeHandoff: async () => {
        calls += 1;
        return 'must not dispatch';
      }
    }
  };
  const handler = createHandler();
  for (const token of [null, `${NATIVE_TOKEN}-wrong`]) {
    await assert.rejects(
      handler(
        createRequest({ token }),
        createResponse(),
        endpoint,
        services,
        { nativeCapabilityToken: NATIVE_TOKEN }
      ),
      (error) => error instanceof HttpError
        && error.status === 401
        && error.code === 'NATIVE_BRIDGE_TOKEN_REQUIRED'
    );
  }
  await assert.rejects(
    handler(
      createRequest(),
      createResponse(),
      endpoint,
      services,
      { nativeCapabilityToken: '' }
    ),
    (error) => error instanceof HttpError
      && error.status === 503
      && error.code === 'NATIVE_BRIDGE_UNAVAILABLE'
  );
  assert.equal(calls, 0);
});

test('native gallery revision handoff rejects bodies and non-canonical batch identifiers before dispatch', async () => {
  let calls = 0;
  const services = {
    galleryRevisionHandoffService: {
      createNativeBridgeHandoff: async () => {
        calls += 1;
        return 'must not dispatch';
      }
    }
  };
  const security = { nativeCapabilityToken: NATIVE_TOKEN };
  const handler = createHandler();

  await assert.rejects(
    handler(
      createRequest({ body: '{"projectRoot":"C:\\\\outside"}' }),
      createResponse(),
      endpoint,
      services,
      security
    ),
    (error) => error instanceof HttpError
      && error.status === 400
      && error.code === 'INVALID_REQUEST'
  );

  const malformedEndpoint = `/desktop/projects/${PROJECT_ID}/gallery-revisions/rev-batch-${'A'.repeat(32)}/prepare-handoff`;
  await assert.rejects(
    handler(
      createRequest(),
      createResponse(),
      malformedEndpoint,
      services,
      security
    ),
    (error) => error instanceof HttpError
      && error.status === 404
      && error.code === 'NOT_FOUND'
  );
  assert.equal(calls, 0);
});
