import assert from 'node:assert/strict';
import test from 'node:test';

import { createProjectApiRouteHandler } from '../src/server/routes/api/project-api-routes.mjs';


class TestHttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}


class TestPipelineTaskRunnerError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
    this.status = 409;
  }
}


const makeHandler = ({ workspaceHttpError = (error) => error } = {}) => createProjectApiRouteHandler({
  HttpError: TestHttpError,
  PipelineTaskRunnerError: TestPipelineTaskRunnerError,
  decodeOverwrite: () => false,
  decodeUploadFilename: () => 'episode.txt',
  exactRequestKeys(value, keys) {
    assert.deepEqual(Object.keys(value).sort(), [...keys].sort());
    return value;
  },
  readJsonBody: async (request) => request.body,
  requireMethod(request, ...allowed) {
    assert.equal(allowed.includes(request.method), true);
  },
  requireEmptyBody: async () => undefined,
  serviceHttpError: (error) => error,
  sendJson(response, status, body) {
    response.status = status;
    response.body = body;
  },
  validateUploadLength: () => undefined,
  validateExternalAssetWorkbookUploadLength: () => undefined,
  validateReferenceUploadLength: () => undefined,
  workspaceHttpError
});


test('builtin generation run routes expose one strict project-scoped command surface', async () => {
  const calls = [];
  const status = { version: 1, projectId: 'project-a', phase: 'classifying' };
  const services = {
    builtinGenerationSupervisor: {
      async start(input) { calls.push(['start', input]); return status; },
      async continueRun(input) { calls.push(['continue', input]); return status; },
      async abandonRecovery(input) { calls.push(['abandon-recovery', input]); return status; },
      async pause(input) { calls.push(['pause', input]); return status; },
      async getStatus(input) { calls.push(['get', input]); return status; },
      async cancel(input) { calls.push(['cancel', input]); return status; }
    }
  };
  const handler = makeHandler();
  const requests = [
    [{ method: 'POST', body: {
      mode: 'reuse-or-build', expectedPresetConfirmedAt: '2026-08-20T08:00:00.000Z'
    } }, '/api/projects/project-a/builtin-generation/run/start', 202],
    [{ method: 'POST' }, '/api/projects/project-a/builtin-generation/run/continue', 200],
    [{ method: 'POST' }, '/api/projects/project-a/builtin-generation/run/abandon-recovery', 200],
    [{ method: 'POST' }, '/api/projects/project-a/builtin-generation/run/pause', 200],
    [{ method: 'GET' }, '/api/projects/project-a/builtin-generation/run', 200],
    [{ method: 'DELETE' }, '/api/projects/project-a/builtin-generation/run', 200]
  ];
  for (const [request, pathname, expectedStatus] of requests) {
    const response = {};
    await handler(request, response, pathname, services);
    assert.equal(response.status, expectedStatus);
    assert.deepEqual(response.body, { ok: true, data: status });
  }
  assert.deepEqual(calls, [
    ['start', {
      projectId: 'project-a', mode: 'reuse-or-build',
      expectedPresetConfirmedAt: '2026-08-20T08:00:00.000Z'
    }],
    ['continue', { projectId: 'project-a' }],
    ['abandon-recovery', { projectId: 'project-a' }],
    ['pause', { projectId: 'project-a' }],
    ['get', { projectId: 'project-a' }],
    ['cancel', { projectId: 'project-a' }]
  ]);
});


test('screenplay upload runs inside the task runner project-idle guard', async () => {
  const events = [];
  const request = { method: 'PUT' };
  const response = {};
  const handler = makeHandler();
  const services = {
    ensureReady: async () => events.push('ready'),
    projectIndex: {
      resolveProject: async (projectId) => events.push(`resolved:${projectId}`)
    },
    taskRunner: {
      async withProjectIdle(projectId, operation) {
        events.push(`guard-start:${projectId}`);
        const result = await operation();
        events.push(`guard-end:${projectId}`);
        return result;
      }
    },
    softwareWorkspace: {
      async importScreenplay(projectId, input) {
        events.push(`import:${projectId}`);
        assert.equal(input.stream, request);
        return { projectId, filename: 'episode.txt', size: 7 };
      }
    }
  };

  await handler(request, response, '/api/projects/project-a/screenplay', services);

  assert.deepEqual(events, [
    'ready',
    'resolved:project-a',
    'guard-start:project-a',
    'import:project-a',
    'guard-end:project-a'
  ]);
  assert.equal(response.status, 201);
  assert.deepEqual(response.body, {
    ok: true,
    data: { projectId: 'project-a', filename: 'episode.txt', size: 7 }
  });
});

test('external asset registration publishes a dedicated maintenance-operation label', async () => {
  let observedMetadata;
  const request = { method: 'PUT' };
  const response = {};
  const handler = makeHandler();
  const services = {
    ensureReady: async () => undefined,
    projectIndex: { resolveProject: async () => undefined },
    taskRunner: {
      async withProjectIdle(_projectId, operation, executionMetadata) {
        observedMetadata = executionMetadata;
        return operation();
      }
    },
    externalAssetRegistrationService: {
      registerWorkbook: async () => ({ assetCount: 1 })
    }
  };

  await handler(request, response, '/api/projects/project-a/asset-queue-registration', services);

  assert.deepEqual(observedMetadata, {
    action: 'register-external-asset-workbook',
    label: '注册外部资产表'
  });
  assert.equal(response.status, 201);
});


test('an active project task rejects screenplay upload before workspace mutation', async () => {
  const busy = new TestPipelineTaskRunnerError('PROJECT_TASK_BUSY', 'project task is active');
  let importCalls = 0;
  const handler = makeHandler({
    workspaceHttpError() {
      assert.fail('task-runner errors must not be mapped as workspace errors');
    }
  });
  const services = {
    ensureReady: async () => undefined,
    projectIndex: { resolveProject: async () => undefined },
    taskRunner: { withProjectIdle: async () => { throw busy; } },
    softwareWorkspace: {
      async importScreenplay() {
        importCalls += 1;
        return { projectId: 'project-a', filename: 'episode.txt', size: 7 };
      }
    }
  };

  await assert.rejects(
    handler({ method: 'PUT' }, {}, '/api/projects/project-a/screenplay', services),
    (error) => error === busy
  );
  assert.equal(importCalls, 0);
});
