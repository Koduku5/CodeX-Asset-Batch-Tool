import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';

import {
  readPipelineLock,
  readProjectExecutionLease
} from '../engine/scripts/lib/pipeline_runtime.mjs';
import { screenplayStoragePaths } from '../engine/scripts/lib/project-storage-layout.mjs';
import { createExternalAssetRegistrationService } from '../src/server/external-asset-registration-service.mjs';
import { createPipelineTaskRunner } from '../src/server/pipeline-task-runner.mjs';
import { UPSTREAM_PIPELINE_ACTIONS } from '../src/server/pipeline-task/upstream-pipeline-gate.mjs';
import { createProjectExecutionCoordinator } from '../src/server/project-execution-coordinator.mjs';
import { ensureCurrentProjectLayoutV4 } from '../src/server/project-storage/current-project-layout.mjs';
import { createProjectApiRouteHandler } from '../src/server/routes/api/project-api-routes.mjs';
import {
  createSystemApiRouteHandler,
  isSystemApiPath
} from '../src/server/routes/api/system-api-routes.mjs';
import { createBuiltinGenerationMutationAdmissions } from '../src/server/server-services.mjs';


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

test('atomic screenplay creation is not swallowed by the generic project-item route', () => {
  assert.equal(isSystemApiPath('/api/projects/from-screenplay'), false);
  assert.equal(isSystemApiPath('/api/projects/an-existing-project'), true);
});


const makeHandler = ({
  workspaceHttpError = (error) => error,
  decodeUploadFilename = () => 'episode.txt'
} = {}) => createProjectApiRouteHandler({
  HttpError: TestHttpError,
  PipelineTaskRunnerError: TestPipelineTaskRunnerError,
  decodeOverwrite: () => false,
  decodeUploadFilename,
  exactRequestKeys(value, keys) {
    assert.deepEqual(Object.keys(value).sort(), [...keys].sort());
    return value;
  },
  readJsonBody: async (request) => request.body,
  readBinaryBody: async (request) => request.body,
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
  validateUploadLength: () => undefined,
  workspaceHttpError
});

const makeSystemHandler = () => createSystemApiRouteHandler({
  CodexAppServerStatusError: class extends Error {},
  HttpError: TestHttpError,
  PipelineTaskRunnerError: TestPipelineTaskRunnerError,
  exactRequestKeys(value) { return value; },
  listProjectCards: async () => [],
  readJsonBody: async (request) => request.body,
  redactForResponse: (value) => value,
  requireEmptyBody: async () => undefined,
  requireMethod(request, ...allowed) {
    assert.equal(allowed.includes(request.method), true);
  },
  sendJson(response, status, body) {
    response.status = status;
    response.body = body;
  },
  serviceHttpError: (error) => error,
  workspaceHttpError: (error) => error
});


test('builtin generation run routes expose one strict project-scoped command surface', async () => {
  const calls = [];
  const status = { version: 1, projectId: 'project-a', phase: 'classifying' };
  const services = {
    builtinGenerationSupervisor: {
      async start(input) { calls.push(['start', input]); return status; },
      async continueRun(input) { calls.push(['continue', input]); return status; },
      async abandonRecovery(input) { calls.push(['abandon-recovery', input]); return status; },
      async cancelPendingRebuild(input) { calls.push(['cancel-pending-rebuild', input]); return status; },
      async recheckQuarantinedResult(input) { calls.push(['quarantine-recheck', input]); return status; },
      async discardQuarantinedResult(input) { calls.push(['quarantine-discard', input]); return status; },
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
    [{ method: 'POST' }, '/api/projects/project-a/builtin-generation/run/cancel-pending-rebuild', 200],
    [{ method: 'POST', body: { claimId: 'claim-a' } },
      '/api/projects/project-a/builtin-generation/run/quarantined-results/recheck', 200],
    [{ method: 'POST', body: { claimId: 'claim-a', requeue: true, confirmed: true } },
      '/api/projects/project-a/builtin-generation/run/quarantined-results/discard', 200],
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
    ['cancel-pending-rebuild', { projectId: 'project-a' }],
    ['quarantine-recheck', { projectId: 'project-a', claimId: 'claim-a' }],
    ['quarantine-discard', {
      projectId: 'project-a', claimId: 'claim-a', requeue: true, confirmed: true
    }],
    ['pause', { projectId: 'project-a' }],
    ['get', { projectId: 'project-a' }],
    ['cancel', { projectId: 'project-a' }]
  ]);
});


test('screenplay upload fails closed before readiness, coordination, or workspace mutation', async () => {
  const events = [];
  const request = { method: 'PUT' };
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

  await assert.rejects(
    handler(request, {}, '/api/projects/project-a/screenplay', services),
    (error) => error.code === 'UPSTREAM_PIPELINE_DISABLED' && error.status === 409
  );
  assert.deepEqual(events, []);
});

test('screenplay project import uses the normalized Supervisor creation boundary', async () => {
  const screenplay = Buffer.from('第一集\n第1场 客厅\n林默走进客厅。');
  const calls = [];
  const request = {
    method: 'POST',
    body: screenplay,
    headers: { 'x-ka-display-name': encodeURIComponent('三集剧本测试') }
  };
  const response = {};
  const handler = makeHandler({ decodeUploadFilename: () => '三集剧本测试.docx' });
  const services = {
    ensureReady: async () => calls.push('ready'),
    screenplayPipelineSupervisor: {
      async createProject(input) {
        calls.push(input);
        return { projectId: 'project-short-script', displayName: input.displayName };
      }
    }
  };

  await handler(request, response, '/api/projects/from-screenplay', services);

  assert.equal(response.status, 201);
  assert.deepEqual(response.body, {
    ok: true,
    data: {
      projectId: 'project-short-script',
      displayName: '三集剧本测试',
      storageMode: 'isolated-project',
      availability: 'available'
    }
  });
  assert.equal(calls[0], 'ready');
  assert.equal(calls[1].displayName, '三集剧本测试');
  assert.equal(calls[1].screenplay.filename, '三集剧本测试.docx');
  assert.equal(calls[1].screenplay.buffer, screenplay);
});

test('screenplay pipeline routes expose only the new Supervisor commands', async () => {
  const calls = [];
  const handler = makeHandler();
  const services = {
    ensureReady: async () => calls.push(['ready']),
    projectIndex: { resolveProject: async (projectId) => calls.push(['resolve', projectId]) },
    screenplayPipelineSupervisor: {
      async getStatus(input) { calls.push(['status', input]); return { projectId: input.projectId, phase: 'frozen' }; },
      async start(input) { calls.push(['start', input]); return { projectId: input.projectId, phase: 'frozen' }; },
      async runScheduler(input) { calls.push(['schedule', input]); return { operationId: input.operationId }; },
      async pause(input) { calls.push(['pause', input]); return { run: { state: 'paused' } }; },
      async continue(input) { calls.push(['continue', input]); return { run: { state: 'running' } }; },
      async restart(input) { calls.push(['restart', input]); return { run: { state: 'running' } }; },
      async cancel(input) { calls.push(['cancel', input]); return { run: { state: 'cancelled' } }; },
      async recover(input) { calls.push(['recover', input]); return { status: { projectId: input.projectId } }; },
      async startReview(input) { calls.push(['review', input]); return { draft: { assets: [] }, unresolvedCases: [] }; },
      async applyReviewCommand(input) { calls.push(['review-command', input]); return { draft: { assets: [] }, unresolvedCases: [] }; },
      async undoReview(input) { calls.push(['review-undo', input]); return { draft: { assets: [] }, unresolvedCases: [] }; },
      async sealReview(input) { calls.push(['review-seal', input]); return { assets: [] }; },
      async generateWorldOverview(input) { calls.push(['world', input]); return { genre: '悬疑', content: '都市。' }; }
    },
    screenplayPipelineDeliveryService: {
      async generateProductionNotes(input) { calls.push(['production-notes', input]); return { completed: true, assetCount: 2 }; },
      async generateExcel(input) { calls.push(['excel', input]); return { completed: true, assetCount: 2 }; },
      async finish(input) { calls.push(['finish', input]); return { completed: true, projectId: input.projectId }; }
    }
  };
  const requests = [
    [{ method: 'GET' }, '/api/projects/project-a/screenplay-pipeline'],
    [{ method: 'POST' }, '/api/projects/project-a/screenplay-pipeline/start'],
    [{ method: 'POST', body: { operationId: 'schedule-1' } }, '/api/projects/project-a/screenplay-pipeline/schedule'],
    [{ method: 'POST', body: { operationId: 'pause-1' } }, '/api/projects/project-a/screenplay-pipeline/pause'],
    [{ method: 'POST', body: { operationId: 'continue-1' } }, '/api/projects/project-a/screenplay-pipeline/continue'],
    [{ method: 'POST', body: { operationId: 'restart-1' } }, '/api/projects/project-a/screenplay-pipeline/restart'],
    [{ method: 'DELETE', body: { operationId: 'cancel-1' } }, '/api/projects/project-a/screenplay-pipeline'],
    [{ method: 'POST' }, '/api/projects/project-a/screenplay-pipeline/recover'],
    [{ method: 'POST' }, '/api/projects/project-a/screenplay-pipeline/review'],
    [{ method: 'POST', body: { sourceRevision: { revisionId: 'r', draftHash: 'h' }, operationId: 'edit-1', command: { type: 'confirm', draftAssetId: 'draft-a' } } }, '/api/projects/project-a/screenplay-pipeline/review/command'],
    [{ method: 'POST', body: { sourceRevision: { revisionId: 'r2', draftHash: 'h2' }, operationId: 'undo-1' } }, '/api/projects/project-a/screenplay-pipeline/review/undo'],
    [{ method: 'POST', body: { sourceRevision: { revisionId: 'r3', draftHash: 'h3' }, operationId: 'seal-1' } }, '/api/projects/project-a/screenplay-pipeline/review/seal'],
    [{ method: 'POST', body: { operationId: 'world-1' } }, '/api/projects/project-a/screenplay-pipeline/world-overview']
    ,[{ method: 'POST', body: { operationId: 'notes-1' } }, '/api/projects/project-a/screenplay-pipeline/production-notes']
    ,[{ method: 'POST', body: { operationId: 'excel-1' } }, '/api/projects/project-a/screenplay-pipeline/excel']
    ,[{ method: 'POST', body: { operationId: 'finish-1' } }, '/api/projects/project-a/screenplay-pipeline/finish']
  ];

  for (const [request, pathname] of requests) {
    const response = {};
    await handler(request, response, pathname, services);
    assert.ok([200, 202].includes(response.status));
    assert.equal(response.body.ok, true);
  }
  assert.deepEqual(calls.filter(([kind]) => !['ready', 'resolve'].includes(kind)).map(([kind]) => kind), [
    'status', 'start', 'schedule', 'pause', 'continue', 'restart', 'cancel', 'recover', 'review',
    'review-command', 'review-undo', 'review-seal', 'world', 'production-notes', 'excel', 'finish'
  ]);
  assert.deepEqual(calls.find(([kind]) => kind === 'schedule'), [
    'schedule', { projectId: 'project-a', operationId: 'schedule-1' }
  ]);
});

test('external asset registration uses its dedicated mutation admission', async () => {
  const events = [];
  const request = { method: 'PUT' };
  const response = {};
  const handler = makeHandler();
  const taskRunner = {
      async withExternalAssetRegistration(projectId, operation) {
        events.push(`admit:${projectId}`);
        const result = await operation();
        events.push(`release:${projectId}`);
        return result;
      },
      async withProjectDeletion(_projectId, operation) { return operation(); }
  };
  const builtinGenerationSupervisor = {
      async withExternalAssetRegistrationAdmission(projectId, operation) {
        events.push(`generation-admit:${projectId}`);
        const result = await operation();
        events.push(`generation-release:${projectId}`);
        return result;
      },
      async withProjectDeletionAdmission(_projectId, operation) { return operation(); }
  };
  const services = {
    ensureReady: async () => undefined,
    projectIndex: { resolveProject: async () => undefined },
    taskRunner,
    builtinGenerationMutationAdmissions: createBuiltinGenerationMutationAdmissions({
      builtinGenerationSupervisor,
      taskRunner
    }),
    externalAssetRegistrationService: {
      registerWorkbook: async () => {
        events.push('register');
        return { assetCount: 1 };
      }
    }
  };

  await handler(request, response, '/api/projects/project-a/asset-queue-registration', services);

  assert.deepEqual(events, [
    'generation-admit:project-a',
    'admit:project-a',
    'register',
    'release:project-a',
    'generation-release:project-a'
  ]);
  assert.equal(response.status, 201);
});

test('retired asset table queue endpoint rejects before reading an upload or entering mutation admission', async () => {
  const events = [];
  const request = { method: 'PUT' };
  const response = {};
  const services = {
    ensureReady: async () => undefined,
    projectIndex: { resolveProject: async () => undefined },
    taskRunner: {
      async withBatchConfigurationMutation(projectId, operation) {
        events.push(`batch-admit:${projectId}`);
        return operation();
      }
    },
    assetTableQueueService: {
      async buildFromWorkbook(input) {
        events.push(`build:${input.projectId}:${input.filename}`);
        return { projectId: input.projectId, queue: { assetCount: 3 } };
      }
    }
  };

  await assert.rejects(makeHandler({ decodeUploadFilename: () => {
    throw new Error('retired route must not inspect an upload');
  } })(request, response, '/api/projects/project-a/asset-table-queue', services), (error) => {
    assert.equal(error.status, 410);
    assert.equal(error.code, 'ASSET_TABLE_QUEUE_RETIRED');
    assert.match(error.message, /监听页面导入外部资产表/u);
    return true;
  });
  assert.deepEqual(events, []);
  assert.equal(response.status, undefined);
});

test('registration route commits through the runner and coordinator then releases every guard', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-registration-route-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  await ensureCurrentProjectLayoutV4(root);
  const cacheDir = join(root, 'cache', 'screenplay');
  const storage = screenplayStoragePaths(cacheDir);
  const resolveProjectRoot = async () => root;
  const coordinator = createProjectExecutionCoordinator({ resolveProjectRoot });
  const runner = createPipelineTaskRunner({
    resolveProjectRoot,
    materializeProjectRuntime: async () => undefined,
    withExternalAssetRegistrationExecution: coordinator.withExternalAssetRegistrationAdmission
  });
  const registeredAt = '2026-08-13T01:02:03.000Z';
  const registration = {
    version: 1,
    source: 'external-workbook',
    filename: 'production.xlsx',
    sha256: 'a'.repeat(64),
    registeredAt,
    assetCount: 1,
    assets: {
      角色: [{
        assetId: 'CHR-001-S07',
        assetName: '林舟（常服）',
        productionNotes: '银灰色常服',
        rowNumber: 2
      }],
      生物: [],
      群演: [],
      场景: [],
      道具: []
    }
  };
  const registrationService = createExternalAssetRegistrationService({
    resolveProjectRoot,
    materializeProjectRuntime: async () => undefined,
    now: () => new Date(registeredAt),
    parseWorkbook: async ({ filename }) => {
      assert.equal(filename, 'production.xlsx');
      return registration;
    }
  });
  const request = Readable.from([Buffer.from('xlsx-fixture')]);
  request.method = 'PUT';
  const response = {};

  await makeHandler({ decodeUploadFilename: () => 'production.xlsx' })(
    request,
    response,
    '/api/projects/project-a/asset-queue-registration',
    {
      ensureReady: async () => undefined,
      projectIndex: { resolveProject: async () => ({ rootPath: root }) },
      taskRunner: runner,
      builtinGenerationMutationAdmissions: createBuiltinGenerationMutationAdmissions({
        builtinGenerationSupervisor: {
          withExternalAssetRegistrationAdmission: async (_projectId, operation) => operation(),
          withProjectDeletionAdmission: async (_projectId, operation) => operation()
        },
        taskRunner: runner
      }),
      externalAssetRegistrationService: registrationService
    }
  );

  assert.equal(response.status, 201);
  assert.deepEqual(Object.keys(response.body.data).sort(), ['projectId', 'registration']);
  assert.equal(response.body.data.registration.assetCount, 1);
  assert.deepEqual(JSON.parse(await readFile(storage.externalAssetRegistration, 'utf8')), {
    version: registration.version,
    source: registration.source,
    filename: registration.filename,
    sha256: registration.sha256,
    registeredAt: registration.registeredAt,
    assetCount: registration.assetCount
  });
  const formal = JSON.parse(await readFile(storage.formalAssets, 'utf8'));
  assert.equal(formal.kind, 'formal-assets-current');
  assert.deepEqual(formal.assets.map(({ assetId }) => assetId), ['CHR-001-S07']);
  await assert.rejects(readFile(storage.imageQueue, 'utf8'), { code: 'ENOENT' });
  assert.deepEqual(runner.listTasks({ projectId: 'project-a' }), []);
  assert.equal(await readPipelineLock(storage.operationLock), null);
  assert.equal(await readProjectExecutionLease(cacheDir), null);
});

test('registration route rejects through the generation guard before acquiring the mutation guard', async () => {
  const events = [];
  const request = { method: 'PUT' };
  const blocked = Object.assign(new Error('当前普通出图尚未完全结束，不能注册或替换外部资产表'), {
    code: 'EXTERNAL_ASSET_REGISTRATION_BLOCKED_BY_GENERATION'
  });
  await assert.rejects(
    makeHandler()(request, {}, '/api/projects/project-a/asset-queue-registration', {
      ensureReady: async () => undefined,
      projectIndex: { resolveProject: async () => undefined },
      builtinGenerationMutationAdmissions: {
        async withExternalAssetRegistration() {
          events.push('generation-rejected');
          throw blocked;
        }
      },
      taskRunner: {
        async withExternalAssetRegistration() { events.push('mutation-admitted'); }
      },
      externalAssetRegistrationService: {
        async registerWorkbook() { events.push('registered'); }
      }
    }),
    (error) => error === blocked
  );
  assert.deepEqual(events, ['generation-rejected']);
});

test('project deletion nests the execution guard inside the generation serial admission', async () => {
  const events = [];
  const response = {};
  const taskRunner = {
    async withExternalAssetRegistration(_projectId, operation) { return operation(); },
    async withProjectDeletion(projectId, operation) {
      events.push(`deletion-admit:${projectId}`);
      const result = await operation();
      events.push(`deletion-release:${projectId}`);
      return result;
    }
  };
  const builtinGenerationSupervisor = {
    async withExternalAssetRegistrationAdmission(_projectId, operation) { return operation(); },
    async withProjectDeletionAdmission(projectId, operation) {
      events.push(`generation-admit:${projectId}`);
      const result = await operation();
      events.push(`generation-release:${projectId}`);
      return result;
    }
  };
  await makeSystemHandler()(
    { method: 'DELETE' },
    response,
    '/api/projects/project-a',
    {
      ensureReady: async () => undefined,
      projectIndex: {
        resolveProject: async () => ({
          metadata: { storageMode: 'isolated-project', availability: 'available' }
        })
      },
      builtinGenerationMutationAdmissions: createBuiltinGenerationMutationAdmissions({
        builtinGenerationSupervisor,
        taskRunner
      }),
      taskRunner,
      screenplayPipelineSupervisor: {
        async coordinateProjectDeletion({ projectId, operationId }) {
          events.push(`screenplay-quiesce:${projectId}:${operationId}`);
        }
      },
      softwareWorkspace: {
        async deleteProject(projectId) {
          events.push(`delete:${projectId}`);
          return { projectId };
        }
      }
    }
  );
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, {
    ok: true,
    data: { projectId: 'project-a', deleted: true }
  });
  assert.deepEqual(events, [
    'generation-admit:project-a',
    'deletion-admit:project-a',
    'screenplay-quiesce:project-a:delete-project-project-a',
    'delete:project-a',
    'deletion-release:project-a',
    'generation-release:project-a'
  ]);
});

test('project deletion rejection never acquires its deletion guard or touches the workspace', async () => {
  const events = [];
  const blocked = Object.assign(new Error('当前普通出图尚未完全结束，不能删除项目'), {
    code: 'PROJECT_DELETE_BLOCKED_BY_GENERATION'
  });
  await assert.rejects(
    makeSystemHandler()(
      { method: 'DELETE' },
      {},
      '/api/projects/project-a',
      {
        ensureReady: async () => undefined,
        projectIndex: {
          resolveProject: async () => ({
            metadata: { storageMode: 'isolated-project', availability: 'available' }
          })
        },
        builtinGenerationMutationAdmissions: {
          async withProjectDeletion() {
            events.push('generation-rejected');
            throw blocked;
          }
        },
        taskRunner: {
          async withProjectDeletion() { events.push('deletion-admitted'); }
        },
        softwareWorkspace: {
          async deleteProject() { events.push('deleted'); }
        }
      }
    ),
    (error) => error === blocked
  );
  assert.deepEqual(events, ['generation-rejected']);
});

test('project deletion fails closed before workspace removal without screenplay quiescence', async () => {
  let deleted = false;
  await assert.rejects(
    makeSystemHandler()(
      { method: 'DELETE' },
      {},
      '/api/projects/project-a',
      {
        ensureReady: async () => undefined,
        projectIndex: {
          resolveProject: async () => ({
            metadata: { storageMode: 'isolated-project', availability: 'available' }
          })
        },
        builtinGenerationMutationAdmissions: {
          async withProjectDeletion(_projectId, operation) { return operation(); }
        },
        taskRunner: {},
        softwareWorkspace: {
          async deleteProject() {
            deleted = true;
            return { projectId: 'project-a' };
          }
        }
      }
    ),
    { code: 'SCREENPLAY_PIPELINE_SUPERVISOR_UNAVAILABLE', status: 503 }
  );
  assert.equal(deleted, false);
});

test('task route rejects upstream actions before acquiring a lease or starting a task', async () => {
  let leaseCalls = 0;
  let startCalls = 0;
  const handler = makeHandler();
  const services = {
    ensureReady: async () => undefined,
    projectIndex: { resolveProject: async () => undefined },
    softwareWorkspace: {},
    taskRunner: {
      startTask() { startCalls += 1; }
    },
    projectExecutionCoordinator: {
      async acquirePipelineTask() { leaseCalls += 1; }
    }
  };

  await assert.rejects(
    handler({
      method: 'POST',
      body: {
        action: 'run-full-pipeline', workbookEpisodeStart: null,
        workbookEpisodeEnd: null, workbookAssetTypes: []
      }
    }, {}, '/api/projects/project-a/tasks', services),
    (error) => error.code === 'UPSTREAM_PIPELINE_DISABLED' && error.status === 409
  );
  assert.equal(leaseCalls, 0);
  assert.equal(startCalls, 0);
});

test('task route keeps the current-formal-asset queue action enabled', async () => {
  const calls = [];
  const handler = makeHandler();
  for (const action of ['build-builtin-queue']) {
    const response = {};
    const services = {
      ensureReady: async () => undefined,
      projectIndex: { resolveProject: async () => undefined },
      softwareWorkspace: {},
      projectExecutionCoordinator: {
        async acquirePipelineTask(input) {
          calls.push(['lease', input]);
          return { owner: 'pipeline', executionId: `execution-${'6'.repeat(32)}` };
        }
      },
      taskRunner: {
        startTask(input, options) {
          calls.push(['start', input, options]);
          return { taskId: `task-${action}`, projectId: input.projectId, action };
        }
      }
    };
    await handler({
      method: 'POST',
      body: {
        action, workbookEpisodeStart: null, workbookEpisodeEnd: null, workbookAssetTypes: []
      }
    }, response, '/api/projects/project-a/tasks', services);
    assert.equal(response.status, 202);
    assert.equal(response.body.data.action, action);
  }
  assert.deepEqual(calls.map(([kind, input]) => [kind, input.action]), [
    ['lease', 'build-builtin-queue'],
    ['start', 'build-builtin-queue']
  ]);
});

test('task route explicitly rejects the retired generic classification action', async () => {
  let leaseCalls = 0;
  let startCalls = 0;
  const handler = makeHandler();
  const services = {
    ensureReady: async () => undefined,
    projectIndex: { resolveProject: async () => undefined },
    softwareWorkspace: {},
    projectExecutionCoordinator: {
      async acquirePipelineTask() { leaseCalls += 1; }
    },
    taskRunner: {
      startTask() { startCalls += 1; }
    }
  };

  await assert.rejects(
    handler({
      method: 'POST',
      body: {
        action: 'classify-prompt-branches', workbookEpisodeStart: null,
        workbookEpisodeEnd: null, workbookAssetTypes: []
      }
    }, {}, '/api/projects/project-a/tasks', services),
    (error) => error.code === 'LEGACY_CLASSIFICATION_DISABLED' && error.status === 409
  );
  assert.equal(leaseCalls, 0);
  assert.equal(startCalls, 0);
});

test('runner defense rejects upstream actions before state allocation or runtime work', () => {
  let rootCalls = 0;
  let materializeCalls = 0;
  let spawnCalls = 0;
  const runner = createPipelineTaskRunner({
    resolveProjectRoot: async () => { rootCalls += 1; return 'unused'; },
    materializeProjectRuntime: async () => { materializeCalls += 1; },
    spawnImpl: () => { spawnCalls += 1; }
  });

  for (const action of UPSTREAM_PIPELINE_ACTIONS) {
    const input = action === 'build-scoped-workbook'
      ? {
          projectId: 'project-a', action,
          workbookEpisodeStart: 1, workbookEpisodeEnd: 1, workbookAssetTypes: ['characters']
        }
      : { projectId: 'project-a', action };
    assert.throws(
      () => runner.startTask(input),
      (error) => error.code === (action === 'build-scoped-workbook' ? 'TASK_INPUT_NOT_ALLOWED' : 'ACTION_NOT_ALLOWED') && error.status === 400,
      action
    );
  }
  assert.deepEqual(runner.listTasks({ projectId: 'project-a' }), []);
  assert.deepEqual({ rootCalls, materializeCalls, spawnCalls }, {
    rootCalls: 0, materializeCalls: 0, spawnCalls: 0
  });
});

test('runner registration admission shares the project-local exclusive gate', async () => {
  let releaseRegistration;
  const registrationBlocked = new Promise((resolvePromise) => {
    releaseRegistration = resolvePromise;
  });
  const runner = createPipelineTaskRunner({
    resolveProjectRoot: async () => 'unused',
    materializeProjectRuntime: async () => {},
    spawnImpl: () => assert.fail('the local admission must reject before spawn')
  });
  const registration = runner.withExternalAssetRegistration('project-a', async () => {
    await registrationBlocked;
    return 'registered';
  });

  assert.throws(
    () => runner.startTask({ projectId: 'project-a', action: 'build-builtin-queue' }),
    (error) => error.code === 'PROJECT_TASK_BUSY' && error.status === 409
  );
  await assert.rejects(
    runner.withProjectIdle('project-a', async () => {}),
    (error) => error.code === 'PROJECT_TASK_BUSY' && error.status === 409
  );
  releaseRegistration();
  assert.equal(await registration, 'registered');
});

test('registration admission blocks both active and pending batch preset writes', async () => {
  let enterRegistration;
  let releaseRegistration;
  const entered = new Promise((resolvePromise) => { enterRegistration = resolvePromise; });
  const blocked = new Promise((resolvePromise) => { releaseRegistration = resolvePromise; });
  const runner = createPipelineTaskRunner({
    resolveProjectRoot: async () => 'unused',
    materializeProjectRuntime: async () => {},
    withProjectExecution: async () => assert.fail(
      'batch preset mutation must not acquire a coordinator execution lease'
    )
  });
  const registration = runner.withExternalAssetRegistration('project-a', async () => {
    enterRegistration();
    await blocked;
  });
  await entered;
  assert.equal(runner.hasActiveTask('project-a'), true);

  let saveCalls = 0;
  const services = {
    taskRunner: runner,
    builtinBatchService: {
      async savePreset() {
        saveCalls += 1;
        return { saved: true };
      }
    }
  };
  const handler = makeHandler();
  for (const pathname of [
    '/api/projects/project-a/builtin-batch',
    '/api/projects/project-a/builtin-batch/pending'
  ]) {
    await assert.rejects(
      handler({ method: 'POST', body: {} }, {}, pathname, services),
      (error) => error.code === 'PROJECT_TASK_BUSY' && error.status === 409,
      pathname
    );
  }
  assert.equal(saveCalls, 0);

  releaseRegistration();
  await registration;
  assert.equal(runner.hasActiveTask('project-a'), false);

  let enterSave;
  let releaseSave;
  const saveEntered = new Promise((resolvePromise) => { enterSave = resolvePromise; });
  const saveBlocked = new Promise((resolvePromise) => { releaseSave = resolvePromise; });
  services.builtinBatchService.savePreset = async () => {
    saveCalls += 1;
    enterSave();
    await saveBlocked;
    return { saved: true };
  };
  const response = {};
  const saving = handler(
    { method: 'POST', body: {} },
    response,
    '/api/projects/project-a/builtin-batch',
    services
  );
  await saveEntered;
  assert.equal(runner.hasActiveTask('project-a'), true);
  await assert.rejects(
    runner.withExternalAssetRegistration('project-a', async () => {}),
    (error) => error.code === 'PROJECT_TASK_BUSY' && error.status === 409
  );
  releaseSave();
  await saving;
  assert.equal(response.status, 200);
  assert.equal(saveCalls, 1);
  assert.equal(runner.hasActiveTask('project-a'), false);
});
