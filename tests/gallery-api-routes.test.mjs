import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';

import { createApiRouteHandler } from '../src/server/routes/api-routes.mjs';
import {
  HttpError,
  exactRequestKeys,
  readJsonBody,
  requireEmptyBody,
  requireMethod,
  sendJson,
  serviceHttpError
} from '../src/server/server-http.mjs';

const PROJECT_ID = 'project-a';
const IMAGE_ID = `img-${'a'.repeat(64)}`;
const BATCH_ID = `rev-batch-${'b'.repeat(32)}`;

const createRequest = ({ method = 'GET', body = null, headers = {} } = {}) => {
  const encoded = body === null
    ? []
    : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8')];
  const request = Readable.from(encoded);
  request.method = method;
  request.headers = {
    ...(body === null ? {} : { 'content-type': 'application/json' }),
    ...headers
  };
  return request;
};

const createResponse = () => {
  const result = { status: null, headers: {}, bytes: Buffer.alloc(0) };
  return {
    result,
    writeHead(status, headers = {}) {
      result.status = status;
      result.headers = headers;
    },
    end(body = '') {
      result.bytes = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
    }
  };
};

const jsonBody = (response) => JSON.parse(response.result.bytes.toString('utf8'));

const createHandler = () => createApiRouteHandler({
  HttpError,
  exactRequestKeys,
  readJsonBody,
  requireEmptyBody,
  requireMethod,
  sendJson,
  serviceHttpError
});

test('gallery API dispatches list, on-demand prompt detail, current selection, and revision creation', async () => {
  const calls = [];
  const services = {
    galleryService: {
      list: async (input) => {
        calls.push(['list', input]);
        return {
          version: 1,
          projectId: PROJECT_ID,
          assets: [{
            assetId: 'CHAR-0001',
            currentImageId: IMAGE_ID,
            promptPreview: 'portrait preview',
            promptAvailable: true
          }]
        };
      },
      getImage: async (input) => {
        calls.push(['detail', input]);
        return {
          version: 1,
          projectId: PROJECT_ID,
          imageId: IMAGE_ID,
          prompt: 'full exact prompt only loaded for this image',
          promptSource: 'exact',
          promptAvailable: true
        };
      },
      setCurrent: async (input) => {
        calls.push(['current', input]);
        return {
          version: 1,
          projectId: PROJECT_ID,
          assetId: 'CHAR-0001',
          imageId: IMAGE_ID,
          currentImageId: IMAGE_ID
        };
      }
    },
    galleryRevisionService: {
      createBatch: async (input) => {
        calls.push(['revision', input]);
        return {
          version: 1,
          projectId: PROJECT_ID,
          batchId: BATCH_ID,
          status: 'ready',
          imageIds: [`img-${'c'.repeat(64)}`]
        };
      }
    }
  };
  const handler = createHandler();

  const list = createResponse();
  await handler(
    createRequest(),
    list,
    `/api/projects/${PROJECT_ID}/gallery`,
    services
  );
  assert.equal(list.result.status, 200);
  assert.equal(jsonBody(list).data.assets[0].promptPreview, 'portrait preview');
  assert.equal(list.result.bytes.includes('full exact prompt'), false);

  const detail = createResponse();
  await handler(
    createRequest(),
    detail,
    `/api/projects/${PROJECT_ID}/gallery/${IMAGE_ID}`,
    services
  );
  assert.equal(detail.result.status, 200);
  assert.equal(jsonBody(detail).data.prompt, 'full exact prompt only loaded for this image');

  const current = createResponse();
  await handler(
    createRequest({ method: 'POST' }),
    current,
    `/api/projects/${PROJECT_ID}/gallery/${IMAGE_ID}/current`,
    services
  );
  assert.equal(current.result.status, 200);
  assert.equal(jsonBody(current).data.currentImageId, IMAGE_ID);

  const revisions = createResponse();
  await handler(
    createRequest({
      method: 'POST',
      body: { imageIds: [IMAGE_ID], instruction: 'Keep everything except the eye color.' }
    }),
    revisions,
    `/api/projects/${PROJECT_ID}/gallery/revisions`,
    services
  );
  assert.equal(revisions.result.status, 202);
  assert.equal(jsonBody(revisions).data.batchId, BATCH_ID);
  assert.deepEqual(calls, [
    ['list', { projectId: PROJECT_ID }],
    ['detail', { projectId: PROJECT_ID, imageId: IMAGE_ID }],
    ['current', { projectId: PROJECT_ID, imageId: IMAGE_ID }],
    ['revision', {
      projectId: PROJECT_ID,
      imageIds: [IMAGE_ID],
      instruction: 'Keep everything except the eye color.'
    }]
  ]);
});

test('gallery image content is served as immutable PNG and supports conditional ETag reads', async () => {
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  let reads = 0;
  const services = {
    galleryService: {
      readImage: async (input) => {
        reads += 1;
        assert.deepEqual(input, { projectId: PROJECT_ID, imageId: IMAGE_ID });
        return {
          bytes,
          etag: '"gallery-image-etag"',
          lastModified: 'Sun, 09 Aug 2026 12:00:00 GMT'
        };
      }
    }
  };
  const handler = createHandler();

  const first = createResponse();
  await handler(
    createRequest(),
    first,
    `/api/projects/${PROJECT_ID}/gallery/${IMAGE_ID}/content`,
    services
  );
  assert.equal(first.result.status, 200);
  assert.equal(first.result.headers['content-type'], 'image/png');
  assert.equal(first.result.headers['x-content-type-options'], 'nosniff');
  assert.equal(first.result.headers.etag, '"gallery-image-etag"');
  assert.match(first.result.headers['cache-control'], /immutable/u);
  assert.deepEqual(first.result.bytes, bytes);

  const conditional = createResponse();
  await handler(
    createRequest({ headers: { 'if-none-match': '"gallery-image-etag"' } }),
    conditional,
    `/api/projects/${PROJECT_ID}/gallery/${IMAGE_ID}/content`,
    services
  );
  assert.equal(conditional.result.status, 304);
  assert.equal(conditional.result.headers.etag, '"gallery-image-etag"');
  assert.equal(conditional.result.bytes.length, 0);
  assert.equal(reads, 2);
});

test('gallery routes reject injected revision fields and malformed image identifiers before service calls', async () => {
  let revisionCalls = 0;
  let imageCalls = 0;
  const services = {
    galleryService: {
      getImage: async () => {
        imageCalls += 1;
      }
    },
    galleryRevisionService: {
      createBatch: async () => {
        revisionCalls += 1;
      }
    }
  };
  const handler = createHandler();

  await assert.rejects(
    handler(
      createRequest({
        method: 'POST',
        body: {
          imageIds: [IMAGE_ID],
          instruction: 'valid',
          projectRoot: 'C:\\outside\\secret'
        }
      }),
      createResponse(),
      `/api/projects/${PROJECT_ID}/gallery/revisions`,
      services
    ),
    (error) => error instanceof HttpError
      && error.status === 400
      && error.code === 'INVALID_REQUEST'
  );
  await assert.rejects(
    handler(
      createRequest(),
      createResponse(),
      `/api/projects/${PROJECT_ID}/gallery/img-not-a-real-id`,
      services
    ),
    (error) => error instanceof HttpError
      && error.status === 404
      && error.code === 'NOT_FOUND'
  );
  assert.equal(revisionCalls, 0);
  assert.equal(imageCalls, 0);
});
