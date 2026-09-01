import assert from 'node:assert/strict';
import { lstat, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createPipelineTaskRunner } from '../src/server/pipeline-task-runner.mjs';
import { createProjectExecutionCoordinator } from '../src/server/project-execution-coordinator.mjs';
import { createSystemApiRouteHandler } from '../src/server/routes/api/system-api-routes.mjs';
import { createScreenplayPipelineSupervisor } from '../src/server/screenplay-pipeline-supervisor.mjs';
import { createBuiltinGenerationMutationAdmissions } from '../src/server/server-services.mjs';
import { createSoftwareWorkspace } from '../src/server/software-workspace.mjs';
import {
  acquirePipelineLock,
  releasePipelineLock
} from '../engine/scripts/lib/pipeline_runtime.mjs';
import { screenplayStoragePaths } from '../engine/scripts/lib/project-storage-layout.mjs';
import { installScreenplayAgentPromptFixtures } from './fixtures/screenplay-agent-prompts.mjs';

class TestHttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

class TestPipelineTaskRunnerError extends Error {}

const makeSystemHandler = () => createSystemApiRouteHandler({
  CodexAppServerStatusError: class extends Error {},
  HttpError: TestHttpError,
  PipelineTaskRunnerError: TestPipelineTaskRunnerError,
  exactRequestKeys: (value) => value,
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

const screenplay = [
  '第1集 删除中的剧本',
  '第1场 客厅',
  '林默走进客厅。'
].join('\n');

test('project DELETE cancels and quiesces an active screenplay run before workspace removal', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-delete-active-screenplay-'));
  let releaseWorld;
  const worldGate = new Promise((resolve) => { releaseWorld = resolve; });
  context.after(() => {
    releaseWorld();
    return rm(root, { recursive: true, force: true });
  });
  const engineRoot = join(root, 'engine');
  const softwareRoot = join(root, 'software');
  await installScreenplayAgentPromptFixtures(engineRoot);
  await writeFile(join(engineRoot, 'assets', 'catalog.json'), '{}\n', 'utf8');

  const events = [];
  const workspace = createSoftwareWorkspace({ softwareRoot, engineRoot });
  const screenplayPipelineSupervisor = createScreenplayPipelineSupervisor({
    workspace,
    clock: () => new Date('2026-08-30T01:02:03.000Z'),
    interruptProjectTurns: async ({ retiredCalls }) => {
      events.push('screenplay-interrupt');
      releaseWorld();
      return retiredCalls.map(() => ({
        status: 'interrupt_requested_before_identity', threadId: null, turnId: null
      }));
    }
  });
  const created = await screenplayPipelineSupervisor.createProject({
    displayName: 'delete-active-screenplay',
    screenplay: { filename: 'delete-active.txt', buffer: Buffer.from(screenplay) }
  });
  await screenplayPipelineSupervisor.start({ projectId: created.projectId });
  const project = await workspace.getProject(created.projectId);

  let reportWorldStarted;
  const worldStarted = new Promise((resolve) => { reportWorldStarted = resolve; });
  let workSettled = false;
  const runningWorld = screenplayPipelineSupervisor.runAdmittedWork({
    projectId: created.projectId,
    kind: 'world',
    key: 'world-overview',
    operationId: 'delete-route-active-world'
  }, async () => {
    events.push('world-started');
    reportWorldStarted();
    await worldGate;
  }).finally(() => {
    workSettled = true;
    events.push('world-settled');
  });
  const runningOutcome = runningWorld.then(
    () => ({ code: null }),
    (error) => ({ code: error?.code })
  );
  await worldStarted;

  const resolveProjectRoot = async (projectId) => (
    await workspace.getProject(projectId)
  ).projectRoot;
  const coordinator = createProjectExecutionCoordinator({ resolveProjectRoot });
  const taskRunner = createPipelineTaskRunner({
    resolveProjectRoot,
    materializeProjectRuntime: async () => undefined,
    withProjectDeletionExecution: coordinator.withProjectDeletion
  });
  const builtinGenerationSupervisor = {
    async withExternalAssetRegistrationAdmission(_projectId, operation) { return operation(); },
    async withProjectDeletionAdmission(_projectId, operation) { return operation(); }
  };
  const response = {};

  const deletionError = await makeSystemHandler()(
    { method: 'DELETE' },
    response,
    `/api/projects/${created.projectId}`,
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
      screenplayPipelineSupervisor,
      softwareWorkspace: {
        async deleteProject(projectId) {
          assert.equal(workSettled, true);
          events.push('workspace-delete');
          return workspace.deleteProject(projectId);
        }
      }
    }
  ).then(() => null, (error) => error);
  if (deletionError) {
    releaseWorld();
    await runningOutcome;
  }

  assert.equal(deletionError, null);
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, {
    ok: true,
    data: { projectId: created.projectId, deleted: true }
  });
  assert.deepEqual(await runningOutcome, { code: 'SCREENPLAY_RUN_FENCE_RETIRED' });
  assert.deepEqual(events, [
    'world-started',
    'screenplay-interrupt',
    'world-settled',
    'workspace-delete'
  ]);
  await assert.rejects(lstat(project.projectRoot), { code: 'ENOENT' });
});

test('project DELETE drains an admitted screenplay Excel workbook build before workspace removal', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-delete-active-screenplay-excel-'));
  let releaseExcel;
  const excelGate = new Promise((resolve) => { releaseExcel = resolve; });
  context.after(() => {
    releaseExcel();
    return rm(root, { recursive: true, force: true });
  });
  const engineRoot = join(root, 'engine');
  const softwareRoot = join(root, 'software');
  await installScreenplayAgentPromptFixtures(engineRoot);
  await writeFile(join(engineRoot, 'assets', 'catalog.json'), '{}\n', 'utf8');

  const events = [];
  const workspace = createSoftwareWorkspace({ softwareRoot, engineRoot });
  const screenplayPipelineSupervisor = createScreenplayPipelineSupervisor({
    workspace,
    clock: () => new Date('2026-08-30T01:02:03.000Z'),
    interruptProjectTurns: async ({ retiredCalls }) => {
      events.push('screenplay-interrupt');
      releaseExcel();
      return retiredCalls.map(() => ({
        status: 'interrupt_requested_before_identity', threadId: null, turnId: null
      }));
    }
  });
  const created = await screenplayPipelineSupervisor.createProject({
    displayName: 'delete-active-screenplay-excel',
    screenplay: { filename: 'delete-active.txt', buffer: Buffer.from(screenplay) }
  });
  await screenplayPipelineSupervisor.start({ projectId: created.projectId });
  const project = await workspace.getProject(created.projectId);
  const pipelineLockPath = screenplayStoragePaths(
    join(project.projectRoot, 'cache', 'screenplay')
  ).pipelineLock;

  let reportExcelStarted;
  const excelStarted = new Promise((resolve) => { reportExcelStarted = resolve; });
  let workSettled = false;
  const runningExcel = screenplayPipelineSupervisor.runAdmittedWork({
    projectId: created.projectId,
    kind: 'excel',
    key: 'excel',
    operationId: 'delete-route-active-excel'
  }, async () => {
    const workbookLock = await acquirePipelineLock(pipelineLockPath, {
      kind: 'workbook_build', key: 'current-formal', leaseMode: 'transient'
    });
    events.push('excel-started');
    reportExcelStarted();
    try {
      await excelGate;
    } finally {
      await releasePipelineLock(pipelineLockPath, {
        kind: 'workbook_build', key: 'current-formal', token: workbookLock.token
      });
      events.push('workbook-lock-released');
    }
  }).finally(() => {
    workSettled = true;
    events.push('excel-settled');
  });
  const runningOutcome = runningExcel.then(
    () => ({ code: null }),
    (error) => ({ code: error?.code })
  );
  await excelStarted;

  const resolveProjectRoot = async (projectId) => (
    await workspace.getProject(projectId)
  ).projectRoot;
  const coordinator = createProjectExecutionCoordinator({ resolveProjectRoot });
  const taskRunner = createPipelineTaskRunner({
    resolveProjectRoot,
    materializeProjectRuntime: async () => undefined,
    withProjectDeletionExecution: coordinator.withProjectDeletion
  });
  const builtinGenerationSupervisor = {
    async withExternalAssetRegistrationAdmission(_projectId, operation) { return operation(); },
    async withProjectDeletionAdmission(_projectId, operation) { return operation(); }
  };
  const response = {};

  const deletionError = await makeSystemHandler()(
    { method: 'DELETE' },
    response,
    `/api/projects/${created.projectId}`,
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
      screenplayPipelineSupervisor,
      softwareWorkspace: {
        async deleteProject(projectId) {
          assert.equal(workSettled, true);
          events.push('workspace-delete');
          return workspace.deleteProject(projectId);
        }
      }
    }
  ).then(() => null, (error) => error);
  if (deletionError) {
    releaseExcel();
    await runningOutcome;
  }

  assert.equal(deletionError, null);
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, {
    ok: true,
    data: { projectId: created.projectId, deleted: true }
  });
  assert.deepEqual(await runningOutcome, { code: 'SCREENPLAY_RUN_FENCE_RETIRED' });
  assert.deepEqual(events, [
    'excel-started',
    'screenplay-interrupt',
    'workbook-lock-released',
    'excel-settled',
    'workspace-delete'
  ]);
  await assert.rejects(lstat(project.projectRoot), { code: 'ENOENT' });
});
