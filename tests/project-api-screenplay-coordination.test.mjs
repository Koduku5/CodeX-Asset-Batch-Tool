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
  requireMethod(request, ...allowed) {
    assert.equal(allowed.includes(request.method), true);
  },
  sendJson(response, status, body) {
    response.status = status;
    response.body = body;
  },
  validateUploadLength: () => undefined,
  workspaceHttpError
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
