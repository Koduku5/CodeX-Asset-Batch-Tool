import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';

import { toPublicHttpError } from '../src/server/public-http-error.mjs';
import { createDesktopRouteHandler } from '../src/server/routes/desktop-routes.mjs';
import {
  API_ASPECT_RATIOS,
  API_IMAGE_SIZES,
  HttpError,
  constantTimeTextEqual,
  exactRequestKeys,
  readJsonBody,
  requireEmptyBody,
  requireMethod,
  sendJson
} from '../src/server/server-http.mjs';

const nativeToken = 'native-capability-token-for-route-tests';
const TEST_PROJECT_ROOT = resolve('tests');
const SOFTWARE_SCRIPTS_ROOT = resolve('engine', 'scripts');

const createRequest = (body) => {
  const request = Readable.from([Buffer.from(JSON.stringify(body), 'utf8')]);
  request.method = 'POST';
  request.headers = {
    'content-type': 'application/json',
    'x-ka-native-token': nativeToken
  };
  return request;
};

const createResponse = () => {
  const result = { status: null, headers: null, body: '' };
  return {
    result,
    writeHead(status, headers) {
      result.status = status;
      result.headers = headers;
    },
    end(body = '') {
      result.body += body;
    }
  };
};

const createHandler = () => createDesktopRouteHandler({
  API_ASPECT_RATIOS,
  API_IMAGE_SIZES,
  HttpError,
  constantTimeTextEqual,
  exactRequestKeys,
  isAbsolute,
  lstat: async () => ({ isFile: () => true, isSymbolicLink: () => false }),
  readJsonBody,
  realpath: async (value) => value,
  relative,
  requireEmptyBody,
  requireMethod,
  resolve,
  sendJson
});

const directoryRedrawInput = (baseUrl) => ({
  baseUrl, username: 'operator', password: 'secret',
  remoteProjectId: 'remote-project', modelId: 'model-1', maxWorkers: 2,
  aspectRatio: '16:9', imageSize: '1K', operation: 'directory_redraw',
  sourceRoot: 'C:\\source-images', outputRoot: 'D:\\redraw-output',
  redrawPrompt: 'Redraw.'
});

const createBatchHarness = () => {
  const calls = { ready: 0, resolve: 0, materialize: 0, coordinate: 0, start: 0 };
  let started;
  return {
    calls,
    services: {
      ensureReady: async () => { calls.ready += 1; },
      projectIndex: { resolveProject: async () => { calls.resolve += 1; return { rootPath: TEST_PROJECT_ROOT }; } },
      softwareWorkspace: {
        materializeProjectRuntime: async () => {
          calls.materialize += 1;
          return { scriptsRoot: SOFTWARE_SCRIPTS_ROOT };
        }
      },
      taskRunner: { withApiBatchIdle: async (_id, _operation, run) => { calls.coordinate += 1; return run(); } }
    },
    security: {
      nativeCapabilityToken: nativeToken,
      startApiBatch: async (value) => { calls.start += 1; started = value; }
    },
    getStarted: () => started
  };
};

test('desktop API batch rejects unsafe base URLs before starting project work', async (t) => {
  const cases = [
    ['protocol', 'ftp://canvas.example.test', 'INVALID_BASE_URL'],
    ['userinfo', 'https://operator:secret@canvas.example.test', 'INVALID_BASE_URL'],
    ['query', 'https://canvas.example.test?mode=batch', 'INVALID_BASE_URL'],
    ['fragment', 'https://canvas.example.test#batch', 'INVALID_BASE_URL'],
    ['length', `https://canvas.example.test/${'a'.repeat(2048)}`, 'INVALID_BASEURL'],
    ['line break', 'https://canvas.example.test/unsafe\npath', 'INVALID_BASEURL'],
    ['public HTTP', 'http://canvas.example.test', 'INSECURE_BASE_URL']
  ];
  for (const [label, baseUrl, code] of cases) {
    await t.test(label, async () => {
      const { calls, services, security } = createBatchHarness();
      await assert.rejects(createHandler()(
        createRequest(directoryRedrawInput(baseUrl)),
        createResponse(),
        '/desktop/projects/project-1/start-api-batch',
        services,
        security
      ), (error) => {
        const publicError = toPublicHttpError(error);
        return publicError instanceof HttpError
          && publicError.status === 400
          && publicError.code === code;
      });
      assert.deepEqual(calls, { ready: 0, resolve: 0, materialize: 0, coordinate: 0, start: 0 });
    });
  }
});

test('desktop API batch preserves valid trimmed base URLs for the executor', async (t) => {
  const cases = [
    ['HTTPS', '  https://canvas.example.test/api/v1/  ', 'https://canvas.example.test/api/v1/'],
    ['local HTTP', ' http://127.0.0.1:3000/api/v1/ ', 'http://127.0.0.1:3000/api/v1/'],
    ['private HTTP', ' http://10.12.0.3:8080/custom/ ', 'http://10.12.0.3:8080/custom/']
  ];
  for (const [label, baseUrl, expected] of cases) {
    await t.test(label, async () => {
      const { services, security, getStarted } = createBatchHarness();
      await createHandler()(
        createRequest(directoryRedrawInput(baseUrl)),
        createResponse(),
        '/desktop/projects/project-1/start-api-batch',
        services,
        security
      );
      assert.equal(getStarted().configuration.baseUrl, expected);
    });
  }
});

test('desktop directory redraw accepts distinct absolute Windows directories and starts the batch', async () => {
  const projectRoot = TEST_PROJECT_ROOT;
  let started = null;
  let coordination = null;
  const response = createResponse();
  const services = {
    ensureReady: async () => {},
    projectIndex: {
      resolveProject: async () => ({ id: 'project-1', rootPath: projectRoot })
    },
    softwareWorkspace: {
      materializeProjectRuntime: async () => ({ scriptsRoot: SOFTWARE_SCRIPTS_ROOT })
    },
    taskRunner: {
      withApiBatchIdle: async (projectId, apiOperation, operation) => {
        coordination = { projectId, apiOperation };
        return operation();
      }
    }
  };
  const security = {
    nativeCapabilityToken: nativeToken,
    startApiBatch: async (value) => { started = value; }
  };

  await createHandler()(
    createRequest({
      baseUrl: 'https://canvas.example.test',
      username: 'operator',
      password: 'secret',
      remoteProjectId: 'remote-project',
      modelId: 'model-1',
      maxWorkers: 2,
      aspectRatio: '16:9',
      imageSize: '1K',
      operation: 'directory_redraw',
      sourceRoot: 'C:\\source-images',
      outputRoot: 'D:\\redraw-output',
      redrawPrompt: 'Keep the composition and redraw the lighting.'
    }),
    response,
    '/desktop/projects/project-1/start-api-batch',
    services,
    security
  );

  assert.equal(response.result.status, 202);
  assert.equal(JSON.parse(response.result.body).data.operation, 'directory_redraw');
  assert.equal(started.configuration.sourceRoot, 'C:\\source-images');
  assert.equal(started.configuration.outputRoot, 'D:\\redraw-output');
  assert.equal(started.configuration.redrawPrompt, 'Keep the composition and redraw the lighting.');
  assert.deepEqual(coordination, { projectId: 'project-1', apiOperation: 'directory_redraw' });
});

test('desktop API batch start fails closed when the project idle coordinator is unavailable', async () => {
  const projectRoot = TEST_PROJECT_ROOT;
  let startCalls = 0;
  const services = {
    ensureReady: async () => {},
    projectIndex: { resolveProject: async () => ({ id: 'project-1', rootPath: projectRoot }) },
    softwareWorkspace: {
      materializeProjectRuntime: async () => ({ scriptsRoot: SOFTWARE_SCRIPTS_ROOT })
    }
  };
  const security = {
    nativeCapabilityToken: nativeToken,
    startApiBatch: async () => { startCalls += 1; }
  };
  await assert.rejects(createHandler()(
    createRequest({
      baseUrl: 'https://canvas.example.test', username: 'operator', password: 'secret',
      remoteProjectId: 'remote-project', modelId: 'model-1', maxWorkers: 2,
      aspectRatio: '16:9', imageSize: '1K', operation: 'directory_redraw',
      sourceRoot: 'C:\\source-images', outputRoot: 'D:\\redraw-output', redrawPrompt: 'Redraw.'
    }),
    createResponse(),
    '/desktop/projects/project-1/start-api-batch',
    services,
    security
  ), (error) => error instanceof HttpError && error.code === 'API_BATCH_COORDINATION_UNAVAILABLE');
  assert.equal(startCalls, 0);
});

test('legacy API settings cannot launch a batch and the sole desktop launch is supervised and project-locked', async () => {
  const [entry, routes, http] = await Promise.all([
    readFile('src/server/desktop-entry.mjs', 'utf8'),
    readFile('src/server/routes/desktop-routes.mjs', 'utf8'),
    readFile('src/server/server-http.mjs', 'utf8')
  ]);
  assert.doesNotMatch(entry, /const openApiSettings|desktopOpenApiSettings/u);
  assert.doesNotMatch(http, /desktopOpenApiSettings|openApiSettings:/u);
  assert.equal((entry.match(/apiBatchSupervisor\.start\(/gu) ?? []).length, 1);
  const childWhitelist = entry.slice(entry.indexOf('const SAFE_CHILD_ENVIRONMENT_KEYS'), entry.indexOf('const openProjectFolder'));
  const folderOpener = entry.slice(entry.indexOf('const openProjectFolder'), entry.indexOf('const canvasService'));
  const batchLauncher = entry.slice(entry.indexOf('const startApiBatch'), entry.indexOf('let exiting'));
  assert.doesNotMatch(childWhitelist, /KA_PROJECT_EXECUTION_ID/u);
  assert.doesNotMatch(folderOpener, /projectExecutionEnvironment/u);
  assert.match(batchLauncher, /\.\.\.projectExecutionChildEnvironment\(safeChildEnvironment\(\)\)/u);
  const formalStart = routes.slice(routes.indexOf('const startApiBatchMatch'), routes.indexOf('const handoffMatch'));
  assert.match(formalStart, /taskRunner\.withApiBatchIdle\(projectId, operation/u);
  assert.doesNotMatch(formalStart, /resume-api-batch/u);
  assert.match(formalStart, /security\.startApiBatch\(/u);
  assert.doesNotMatch(formalStart, /else\s*\{\s*job = await start\(\)/u);
  const legacySettings = routes.slice(routes.indexOf('const apiSettingsMatch'), routes.indexOf('const match = pathname.match'));
  assert.match(legacySettings, /configured: true/u);
  assert.doesNotMatch(legacySettings, /start_api_batch|security\.(?:startApiBatch|openApiSettings)/u);
});

test('desktop API batch start reports the supervised job receipt and status endpoint', async () => {
  const projectRoot = TEST_PROJECT_ROOT;
  const services = {
    ensureReady: async () => {},
    projectIndex: { resolveProject: async () => ({ id: 'project-1', rootPath: projectRoot }) },
    softwareWorkspace: {
      materializeProjectRuntime: async () => ({ scriptsRoot: SOFTWARE_SCRIPTS_ROOT })
    },
    taskRunner: {
      withApiBatchIdle: async (_projectId, _apiOperation, operation) => operation()
    }
  };
  const completion = Promise.resolve();
  const security = {
    nativeCapabilityToken: nativeToken,
    startApiBatch: async () => ({
      jobId: 'api-batch-route-1', status: 'running',
      startedAt: '2026-08-09T00:00:00.000Z', completion
    }),
    getApiBatchStatus: async ({ projectId }) => ({
      projectId, jobId: 'api-batch-route-1', status: 'failed',
      startedAt: '2026-08-09T00:00:00.000Z', finishedAt: '2026-08-09T00:00:01.000Z',
      exitCode: 1, log: { text: 'startup failed', truncated: false }
    })
  };
  const startResponse = createResponse();
  await createHandler()(
    createRequest({
      baseUrl: 'https://canvas.example.test', username: 'operator', password: 'secret',
      remoteProjectId: 'remote-project', modelId: 'model-1', maxWorkers: 2,
      aspectRatio: '16:9', imageSize: '1K', operation: 'directory_redraw',
      sourceRoot: 'C:\\source-images', outputRoot: 'D:\\redraw-output', redrawPrompt: 'Redraw.'
    }),
    startResponse,
    '/desktop/projects/project-1/start-api-batch',
    services,
    security
  );
  const receipt = JSON.parse(startResponse.result.body).data;
  assert.equal(receipt.jobId, 'api-batch-route-1');
  assert.equal(receipt.status, 'running');

  const statusRequest = Readable.from([]);
  statusRequest.method = 'GET';
  statusRequest.headers = { 'x-ka-native-token': nativeToken };
  const statusResponse = createResponse();
  await createHandler()(
    statusRequest,
    statusResponse,
    '/desktop/projects/project-1/api-batch-status',
    services,
    security
  );
  assert.equal(JSON.parse(statusResponse.result.body).data.status, 'failed');
  assert.equal(JSON.parse(statusResponse.result.body).data.log.text, 'startup failed');
});
