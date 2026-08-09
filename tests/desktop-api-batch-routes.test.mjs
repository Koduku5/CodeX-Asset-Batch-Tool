import assert from 'node:assert/strict';
import { isAbsolute, relative, resolve } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';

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

test('desktop directory redraw accepts distinct absolute Windows directories and starts the batch', async () => {
  const projectRoot = resolve('test-project');
  let started = null;
  const response = createResponse();
  const services = {
    ensureReady: async () => {},
    projectIndex: {
      resolveProject: async () => ({ id: 'project-1', rootPath: projectRoot })
    },
    softwareWorkspace: {
      materializeProjectRuntime: async () => {}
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
});
