import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import {
  createPipelineTaskRunner as createBasePipelineTaskRunner,
  PIPELINE_TASK_ACTIONS,
  PipelineTaskRunnerError
} from '../src/server/pipeline-task-runner.mjs';
import { resolvePipelineActionSpec } from '../src/server/pipeline-task/action-specs.mjs';
import { publicTask } from '../src/server/pipeline-task/contracts.mjs';
import { resolveRuntimeFile } from '../src/server/pipeline-task/runtime-resolution.mjs';
import { DEFAULT_SOFTWARE_SCRIPTS_ROOT } from '../src/server/software-runtime-layout.mjs';

const SOFTWARE_SCRIPTS_ROOT = await realpath(DEFAULT_SOFTWARE_SCRIPTS_ROOT);

const createPipelineTaskRunner = (options) => createBasePipelineTaskRunner({
  ...options,
  materializeProjectRuntime: async input => ({ ...(await options?.materializeProjectRuntime?.(input) ?? {}), scriptsRoot:SOFTWARE_SCRIPTS_ROOT })
});

const makeProjectRoot = async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-pipeline-task-'));
  await Promise.all([
    mkdir(path.join(root, 'assets', '图片生成', 'prompts', 'modifiers'), { recursive: true }),
    mkdir(path.join(root, '输出'), { recursive: true })
  ]);
  await Promise.all([
    writeFile(path.join(root, 'assets', '图片生成', 'prompts', 'catalog.json'), '{}\n', 'utf8'),
    writeFile(path.join(root, 'assets', '图片生成', 'prompts', 'modifiers', 'condition-modules-v1.json'), '{}\n', 'utf8'),
    writeFile(path.join(root, '输出', '剧本资产制表.xlsx'), 'test workbook', 'utf8')
  ]);
  return root;
};

const makeChild = () => {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  return child;
};

const waitFor = async (read, predicate, timeout = 2000) => {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const value = read();
    if (predicate(value)) return value;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 5));
  }
  throw new Error('Timed out waiting for task state');
};

const sequenceClock = () => {
  let tick = 0;
  return () => new Date(Date.UTC(2026, 7, 4, 0, 0, tick++));
};

test('public task exposes the last well-formed Agent failure as structured data', () => {
  const task = publicTask({
    taskId: 'task-agent-error', projectId: 'alpha', action: 'analyze-screenplay', status: 'failed',
    queuedAt: '2026-08-24T00:00:00.000Z', startedAt: '2026-08-24T00:00:01.000Z',
    finishedAt: '2026-08-24T00:00:02.000Z', exitCode: 1, projectRoot: null,
    rawLog: 'starting\nKA_AGENT_ERROR {"ok":false,"code":"INVALID_AGENT_RESULT","message":"RC-0010 漏少 EP022-P001:seed_s1_object_1"}\n',
    rawLogTruncated: false
  }, 4096);
  assert.deepEqual(task.failure, {
    code: 'INVALID_AGENT_RESULT',
    message: 'RC-0010 漏少 EP022-P001:seed_s1_object_1'
  });
});

test('successful automatic analysis with pending decisions is a review state, not a failure', () => {
  const task = publicTask({
    taskId: 'task-review', projectId: 'alpha', action: 'analyze-screenplay', status: 'succeeded',
    queuedAt: '2026-08-24T00:00:00.000Z', startedAt: '2026-08-24T00:00:01.000Z',
    finishedAt: '2026-08-24T00:00:02.000Z', exitCode: 0, projectRoot: null,
    rawLog: `KA_AGENT_RESULT ${JSON.stringify({
      completed: true,
      workflowStatus: 'WAITING_FOR_REVIEW',
      pendingReviewCases: 21,
      qualityFlags: ['REVIEW_BUDGET_EXCEEDED'],
      reviewBudget: { target: 10, limit: 20, actual: 21, excess: 1, budgetExceeded: true }
    })}\n`,
    rawLogTruncated: false
  }, 4096);
  assert.equal(task.status, 'waiting_for_review');
  assert.equal(task.failure, null);
  assert.equal(task.pendingReviewCases, 21);
  assert.deepEqual(task.qualityFlags, ['REVIEW_BUDGET_EXCEEDED']);
});

const authorityPhaseForAction = (action) => ({
  'run-full-pipeline': 'split',
  'finalize-after-confirmation': 'asset-visual-specs',
  'validate-and-build-workbook': 'excel'
}[action] ?? 'split');

const makeAuthorityHarness = ({
  phase = ({ action }) => authorityPhaseForAction(action),
  pendingCount = () => 0,
  screenplayCount = () => 1,
  stages = () => [],
  onRenew = () => {}
} = {}) => {
  let sequence = 0;
  let active = null;
  let request = null;
  return {
    dependencies: {
      renewProjectExecution: async (lease, patch) => {
        const renewed = { ...lease, ...patch, token: `token-renewed-${sequence}-${patch.phase ?? 'same'}` };
        active = renewed;
        onRenew(patch, renewed);
        return renewed;
      },
      readWorkbenchSnapshot: async () => {
        const selectedPhase = phase(request);
        return {
          schemaVersion: 3,
          pipeline: {
            phase: selectedPhase,
            state: 'active',
            stages: stages(request),
            currentTask: { taskId: active.executionId },
            execution: {
              liveness: 'live',
              resumable: false,
              owner: 'pipeline',
              stageId: selectedPhase,
              taskId: active.taskId,
              startedAt: active.startedAt
            }
          },
          screenplay: { known: true, count: screenplayCount(request) },
          pending: { known: true, count: pendingCount(request) }
        };
      }
    },
    start(runner, input) {
      sequence += 1;
      request = input;
      const executionId = `execution-${sequence.toString(16).padStart(32, '0')}`;
      const lease = {
        projectId: input.projectId,
        executionId,
        owner: 'pipeline',
        state: 'queued',
        phase: authorityPhaseForAction(input.action),
        action: input.action,
        taskId: null,
        token: `token-original-${sequence}`,
        startedAt: '2026-08-04T00:00:00.000Z'
      };
      active = lease;
      return runner.startTask(input, { executionLease: lease });
    }
  };
};













test('missing project runtime errors identify the safe relative file path', async (context) => {
  const root = await makeProjectRoot();
  context.after(() => rm(root, { recursive: true, force: true }));

  await assert.rejects(
    resolveRuntimeFile(root, ['assets', 'missing.json'], SOFTWARE_SCRIPTS_ROOT),
    (error) => error instanceof PipelineTaskRunnerError
      && error.code === 'RUNTIME_FILE_MISSING'
      && error.message === '项目运行文件缺失：assets/missing.json'
  );
});



















test('builtin queue build uses only the fixed node wrapper and queue claims are not exposed', async (context) => {
  const root = await makeProjectRoot();
  context.after(() => rm(root, { recursive: true, force: true }));
  const calls = [];
  const children = [];
  let taskNumber = 0;
  const runner = createPipelineTaskRunner({
    resolveProjectRoot: async () => root,
    materializeProjectRuntime: async () => {},
    spawnImpl: (...args) => {
      calls.push(args);
      const child = makeChild();
      children.push(child);
      return child;
    },
    createTaskId: () => `task-builtin-${++taskNumber}`
  });
  const canonicalRoot = await realpath(root);

  const build = runner.startTask({ projectId: 'alpha', action: 'build-builtin-queue' });
  await waitFor(() => calls.length, (length) => length === 1);
  assert.deepEqual(calls[0][1].slice(-5), [
    path.join(SOFTWARE_SCRIPTS_ROOT, 'commands', 'node.ps1'),
    '-ProjectRoot', canonicalRoot,
    path.join(SOFTWARE_SCRIPTS_ROOT, 'pipeline', 'build_image_queue.mjs'),
    canonicalRoot
  ]);
  children[0].emit('close', 0);
  await waitFor(() => runner.getTask(build.taskId), (value) => value.status === 'succeeded');

  assert.throws(
    () => runner.startTask({ projectId: 'alpha', action: 'claim-next-builtin-image' }),
    (error) => error instanceof PipelineTaskRunnerError && error.code === 'ACTION_NOT_ALLOWED'
  );
  assert.equal(calls.length, 1);
});



test('queue build uses the project snapshot wrappers with an argument array and returns a redacted DTO', async (context) => {
  const root = await makeProjectRoot();
  context.after(() => rm(root, { recursive: true, force: true }));
  const child = makeChild();
  const calls = [];
  const materialized = [];
  const runner = createPipelineTaskRunner({
    resolveProjectRoot: async (projectId) => ({ rootPath: root, projectId }),
    materializeProjectRuntime: async (input) => materialized.push(input),
    spawnImpl: (...args) => {
      calls.push(args);
      return child;
    },
    environment: {
      PATH: 'C:\\Windows\\System32',
      USERPROFILE: 'C:\\Users\\tester',
      KA_ASSET_CACHE_FIRST_PROMPT: '1',
      KA_ASSET_ENGINE_VERSION: 'v4-shadow',
      KA_NODE_MODULES: 'C:\\runtime\\node_modules',
      KA_NODE_RUNTIME: 'C:\\runtime\\node.exe',
      KA_PYTHON_RUNTIME: 'C:\\runtime\\python.exe',
      API_KEY: 'must-not-reach-child',
      ACCESS_TOKEN: 'must-not-reach-child'
    },
    now: sequenceClock(),
    createTaskId: () => 'task-split-1'
  });

  const accepted = runner.startTask({ projectId: 'alpha', action: 'build-builtin-queue' });
  assert.equal(accepted.status, 'queued');
  assert.equal(accepted.startedAt, null);
  await waitFor(() => runner.getTask(accepted.taskId), (task) => calls.length === 1 && task.status === 'running');

  const canonicalRoot = await realpath(root);
  assert.deepEqual(materialized, [{ projectId: 'alpha', projectRoot: canonicalRoot }]);
  const [executable, args, options] = calls[0];
  assert.equal(executable, 'powershell.exe');
  assert.deepEqual(args, [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    path.join(SOFTWARE_SCRIPTS_ROOT, 'commands', 'node.ps1'),
    '-ProjectRoot', canonicalRoot,
    path.join(SOFTWARE_SCRIPTS_ROOT, 'pipeline', 'build_image_queue.mjs'),
    canonicalRoot
  ]);
  assert.equal(options.cwd, canonicalRoot);
  assert.equal(options.shell, false);
  assert.equal(options.windowsHide, true);
  assert.deepEqual(options.stdio, ['ignore', 'pipe', 'pipe']);
  assert.equal(options.env.API_KEY, undefined);
  assert.equal(options.env.ACCESS_TOKEN, undefined);
  assert.equal(options.env.PATH, 'C:\\Windows\\System32');
  assert.equal(options.env.KA_ASSET_CACHE_FIRST_PROMPT, undefined);
  assert.equal(options.env.KA_ASSET_ENGINE_VERSION, undefined);
  assert.equal(options.env.KA_NODE_MODULES, 'C:\\runtime\\node_modules');
  assert.equal(options.env.KA_NODE_RUNTIME, 'C:\\runtime\\node.exe');
  assert.equal(options.env.KA_PYTHON_RUNTIME, 'C:\\runtime\\python.exe');

  child.stdout.write(`processed ${canonicalRoot} PID: 4321\n`);
  child.stderr.write('API_KEY=very-secret sk-abcdefghijk\n');
  child.emit('close', 0);
  const complete = await waitFor(
    () => runner.getTask(accepted.taskId),
    (task) => task.status === 'succeeded'
  );
  assert.equal(complete.exitCode, 0);
  assert.ok(complete.startedAt);
  assert.ok(complete.finishedAt);
  const serialized = JSON.stringify(complete);
  assert.equal(serialized.toLowerCase().includes(canonicalRoot.toLowerCase()), false);
  assert.equal(serialized.includes('very-secret'), false);
  assert.equal(serialized.includes('abcdefghijk'), false);
  assert.equal(serialized.includes('4321'), false);
  assert.equal(Object.hasOwn(complete, 'pid'), false);
  assert.equal(serialized.includes('processId'), false);
});

test('one project can have only one queued or running task while other projects remain independent', async (context) => {
  const root = await makeProjectRoot();
  context.after(() => rm(root, { recursive: true, force: true }));
  const children = [];
  const calls = [];
  let taskNumber = 0;
  const runner = createPipelineTaskRunner({
    resolveProjectRoot: async () => root,
    materializeProjectRuntime: async () => {},
    spawnImpl: (...args) => {
      const child = makeChild();
      children.push(child);
      calls.push(args);
      return child;
    },
    createTaskId: () => `task-busy-${++taskNumber}`
  });

  const alpha = runner.startTask({ projectId: 'alpha', action: 'build-builtin-queue' });
  assert.equal(runner.hasActiveTask('alpha'), true);
  assert.throws(
    () => runner.startTask({ projectId: 'alpha', action: 'build-builtin-queue' }),
    (error) => error instanceof PipelineTaskRunnerError
      && error.status === 409
      && error.code === 'PROJECT_TASK_BUSY'
  );
  const beta = runner.startTask({ projectId: 'beta', action: 'build-builtin-queue' });
  await waitFor(() => children.length, (length) => length === 2);
  children[0].emit('close', 0);
  children[1].emit('close', 0);
  await waitFor(() => runner.getTask(alpha.taskId), (task) => task.status === 'succeeded');
  const completeBeta = await waitFor(() => runner.getTask(beta.taskId), (task) => task.status === 'succeeded');
  assert.equal(completeBeta.exitCode, 0);
  assert.equal(runner.hasActiveTask('alpha'), false);

  const nextAlpha = runner.startTask({ projectId: 'alpha', action: 'build-builtin-queue' });
  await waitFor(() => children.length, (length) => length === 3);
  assert.equal(nextAlpha.action, 'build-builtin-queue');
  assert.deepEqual(calls[2][1].slice(-5), [
    path.join(SOFTWARE_SCRIPTS_ROOT, 'commands', 'node.ps1'),
    '-ProjectRoot', await realpath(root),
    path.join(SOFTWARE_SCRIPTS_ROOT, 'pipeline', 'build_image_queue.mjs'), await realpath(root)
  ]);
  children[2].emit('close', 0);
  await waitFor(() => runner.getTask(nextAlpha.taskId), (task) => task.status === 'succeeded');
  assert.equal(runner.listTasks({ projectId: 'alpha' }).length, 2);
});

test('running tasks can be paused and shutdown interrupts every child before rejecting new work', async (context) => {
  const root = await makeProjectRoot();
  context.after(() => rm(root, { recursive: true, force: true }));
  const children = [];
  const signals = [];
  let taskNumber = 0;
  const runner = createPipelineTaskRunner({
    resolveProjectRoot: async () => root,
    materializeProjectRuntime: async () => {},
    spawnImpl: () => {
      const child = makeChild();
      child.kill = (signal) => {
        signals.push(signal);
        if (children.length > 1) queueMicrotask(() => child.emit('close', null));
        return true;
      };
      children.push(child);
      return child;
    },
    createTaskId: () => `task-pause-${++taskNumber}`
  });

  const first = runner.startTask({ projectId: 'alpha', action: 'build-builtin-queue' });
  await waitFor(() => runner.getTask(first.taskId), (task) => task.status === 'running');
  const pausing = await runner.pauseTask(first.taskId);
  assert.equal(pausing.status, 'pausing');
  assert.equal(runner.hasActiveTask('alpha'), true);
  assert.match(pausing.log.text, /用户暂停/u);
  assert.deepEqual(signals, ['SIGTERM']);
  assert.throws(
    () => runner.startTask({ projectId: 'alpha', action: 'build-builtin-queue' }),
    (error) => error instanceof PipelineTaskRunnerError && error.code === 'PROJECT_TASK_BUSY'
  );
  children[0].emit('close', null);
  const paused = await waitFor(() => runner.getTask(first.taskId), (task) => task.status === 'paused');
  assert.equal(runner.hasActiveTask('alpha'), false);
  assert.ok(paused.finishedAt);

  const second = runner.startTask({ projectId: 'beta', action: 'build-builtin-queue' });
  await waitFor(() => runner.getTask(second.taskId), (task) => task.status === 'running');
  await runner.shutdown();
  assert.equal(runner.getTask(second.taskId).status, 'paused');
  assert.match(runner.getTask(second.taskId).log.text, /软件正在退出/u);
  assert.throws(
    () => runner.startTask({ projectId: 'gamma', action: 'build-builtin-queue' }),
    (error) => error instanceof PipelineTaskRunnerError && error.code === 'TASK_RUNNER_STOPPING'
  );
  assert.equal(children.length, 2);
  assert.deepEqual(signals, ['SIGTERM', 'SIGTERM']);
});

test('a paused task keeps the project occupied until both its parent and tree terminator close', async (context) => {
  const root = await makeProjectRoot();
  context.after(() => rm(root, { recursive: true, force: true }));
  const child = makeChild();
  child.kill = () => true;
  const killer = new EventEmitter();
  const terminations = [];
  const runner = createPipelineTaskRunner({
    resolveProjectRoot: async () => root,
    materializeProjectRuntime: async () => {},
    spawnImpl: () => child,
    terminateProcessTree: (selected, options) => {
      terminations.push([selected, options]);
      return killer;
    },
    createTaskId: () => 'task-wait-for-tree-termination'
  });
  const task = runner.startTask({ projectId: 'alpha', action: 'build-builtin-queue' });
  await waitFor(() => runner.getTask(task.taskId), (value) => value.status === 'running');

  await runner.pauseTask(task.taskId);
  child.emit('close', null);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(runner.getTask(task.taskId).status, 'pausing');
  assert.equal(runner.hasActiveTask('alpha'), true);
  assert.deepEqual(terminations, [[child, { force: false }]]);

  killer.emit('close', 0);
  const paused = await waitFor(() => runner.getTask(task.taskId), (value) => value.status === 'paused');
  assert.equal(paused.finishedAt !== null, true);
  assert.equal(runner.hasActiveTask('alpha'), false);
});

test('a paused task is not published until its project execution lease is released', async (context) => {
  const root = await makeProjectRoot();
  context.after(() => rm(root, { recursive: true, force: true }));
  const child = makeChild();
  let releaseLease;
  let releaseStarted;
  const leaseReleaseStarted = new Promise((resolvePromise) => { releaseStarted = resolvePromise; });
  const leaseReleaseGate = new Promise((resolvePromise) => { releaseLease = resolvePromise; });
  const executionLease = {
    projectId: 'alpha',
    executionId: `execution-${'c'.repeat(32)}`,
    owner: 'pipeline',
    cacheDir: path.join(root, 'cache')
  };
  const runner = createPipelineTaskRunner({
    resolveProjectRoot: async () => root,
    materializeProjectRuntime: async () => {},
    spawnImpl: () => child,
    releaseProjectExecution: async () => {
      releaseStarted();
      await leaseReleaseGate;
    },
    createTaskId: (() => {
      let taskNumber = 0;
      return () => `task-wait-for-execution-release-${++taskNumber}`;
    })()
  });
  const task = runner.startTask(
    { projectId: 'alpha', action: 'build-builtin-queue' },
    { executionLease }
  );
  await waitFor(() => runner.getTask(task.taskId), (value) => value.status === 'running');

  await runner.pauseTask(task.taskId);
  child.emit('close', null);
  await leaseReleaseStarted;
  assert.equal(runner.getTask(task.taskId).status, 'pausing');
  assert.equal(runner.hasActiveTask('alpha'), true);
  assert.throws(
    () => runner.startTask({ projectId: 'alpha', action: 'build-builtin-queue' }),
    (error) => error instanceof PipelineTaskRunnerError && error.code === 'PROJECT_TASK_BUSY'
  );

  releaseLease();
  const paused = await waitFor(() => runner.getTask(task.taskId), (value) => value.status === 'paused');
  assert.equal(paused.finishedAt !== null, true);
  assert.equal(runner.hasActiveTask('alpha'), false);
  const next = runner.startTask({ projectId: 'alpha', action: 'build-builtin-queue' });
  assert.equal(next.status, 'queued');
});

test('project-idle operations reject active tasks and block new tasks until the operation finishes', async (context) => {
  const root = await makeProjectRoot();
  context.after(() => rm(root, { recursive: true, force: true }));
  const children = [];
  let taskNumber = 0;
  let genericArgumentCount = 0;
  let genericExecutionMetadata = null;
  const apiCoordination = [];
  const runner = createPipelineTaskRunner({
    resolveProjectRoot: async () => root,
    materializeProjectRuntime: async () => {},
    spawnImpl: () => {
      const child = makeChild();
      children.push(child);
      return child;
    },
    createTaskId: () => `task-project-idle-${++taskNumber}`,
    withProjectExecution: async (...args) => {
      genericArgumentCount = args.length;
      genericExecutionMetadata = args[2];
      return args[1]();
    },
    withApiBatchExecution: async (projectId, apiOperation, operation) => {
      apiCoordination.push([projectId, apiOperation]);
      return operation();
    }
  });

  const active = runner.startTask({ projectId: 'alpha', action: 'build-builtin-queue' });
  await assert.rejects(
    runner.withProjectIdle('alpha', async () => 'must not run'),
    (error) => error instanceof PipelineTaskRunnerError
      && error.status === 409
      && error.code === 'PROJECT_TASK_BUSY'
  );
  await waitFor(() => children.length, (length) => length === 1);
  children[0].emit('close', 0);
  await waitFor(() => runner.getTask(active.taskId), (task) => task.status === 'succeeded');

  let releaseOperation;
  const operationGate = new Promise((resolvePromise) => { releaseOperation = resolvePromise; });
  const operation = runner.withProjectIdle('alpha', async () => {
    await operationGate;
    return 'removed';
  }, { action: 'desktop-api-batch:generate' });
  await assert.rejects(
    runner.withApiBatchIdle('alpha', 'generate', async () => 'must not run'),
    (error) => error.code === 'PROJECT_TASK_BUSY'
  );
  assert.throws(
    () => runner.startTask({ projectId: 'alpha', action: 'build-builtin-queue' }),
    (error) => error instanceof PipelineTaskRunnerError
      && error.status === 409
      && error.code === 'PROJECT_TASK_BUSY'
  );
  releaseOperation();
  assert.equal(await operation, 'removed');
  assert.equal(genericArgumentCount, 3);
  assert.deepEqual(genericExecutionMetadata, { action: 'desktop-api-batch:generate' });
  assert.equal(runner.hasActiveTask('alpha'), false);
  await assert.rejects(
    runner.withProjectIdle('alpha', async () => { throw new Error('operation failed'); }),
    /operation failed/u
  );

  let enterApiOperation;
  let releaseApiOperation;
  const apiEntered = new Promise((resolvePromise) => { enterApiOperation = resolvePromise; });
  const apiGate = new Promise((resolvePromise) => { releaseApiOperation = resolvePromise; });
  const apiOperation = runner.withApiBatchIdle('alpha', 'directory_redraw', async () => {
    enterApiOperation();
    await apiGate;
    return 'redrawn';
  });
  await apiEntered;
  await assert.rejects(
    runner.withProjectIdle('alpha', async () => 'must not run'),
    (error) => error.code === 'PROJECT_TASK_BUSY'
  );
  releaseApiOperation();
  assert.equal(await apiOperation, 'redrawn');
  assert.deepEqual(apiCoordination, [['alpha', 'directory_redraw']]);

  const afterFailure = runner.startTask({ projectId: 'alpha', action: 'build-builtin-queue' });
  await waitFor(() => children.length, (length) => length === 2);
  children[1].emit('close', 0);
  await waitFor(() => runner.getTask(afterFailure.taskId), (task) => task.status === 'succeeded');
  assert.throws(() => runner.hasActiveTask('../alpha'), { code: 'INVALID_PROJECT_ID' });
});

test('spawn errors and setup errors finish as failed tasks without leaking paths', async (context) => {
  const root = await makeProjectRoot();
  context.after(() => rm(root, { recursive: true, force: true }));
  const child = makeChild();
  let taskNumber = 0;
  const runner = createPipelineTaskRunner({
    resolveProjectRoot: async (projectId) => {
      if (projectId === 'missing') throw new Error(`missing at ${root}`);
      return root;
    },
    materializeProjectRuntime: async () => {},
    spawnImpl: () => child,
    createTaskId: () => `task-error-${++taskNumber}`
  });

  const processFailure = runner.startTask({ projectId: 'alpha', action: 'build-builtin-queue' });
  await waitFor(() => runner.getTask(processFailure.taskId), (task) => task.status === 'running');
  child.emit('error', new Error(`cannot start C:\\private\\tool.exe password=hunter2 PID 7654`));
  const failed = await waitFor(() => runner.getTask(processFailure.taskId), (task) => task.status === 'failed');
  assert.equal(failed.exitCode, null);
  const serialized = JSON.stringify(failed);
  for (const forbidden of ['C:\\private', 'hunter2', '7654']) assert.equal(serialized.includes(forbidden), false);

  const setupFailure = runner.startTask({ projectId: 'missing', action: 'build-builtin-queue' });
  const setupResult = await waitFor(() => runner.getTask(setupFailure.taskId), (task) => task.status === 'failed');
  assert.equal(JSON.stringify(setupResult).includes(root), false);
});

test('task logs are bounded and report truncation', async (context) => {
  const root = await makeProjectRoot();
  context.after(() => rm(root, { recursive: true, force: true }));
  const child = makeChild();
  const runner = createPipelineTaskRunner({
    resolveProjectRoot: async () => root,
    materializeProjectRuntime: async () => {},
    spawnImpl: () => child,
    maxLogCharacters: 256,
    createTaskId: () => 'task-long-log'
  });
  const task = runner.startTask({ projectId: 'alpha', action: 'build-builtin-queue' });
  await waitFor(() => runner.getTask(task.taskId), (value) => value.status === 'running');
  child.stdout.write('x'.repeat(10_000));
  child.emit('close', 0);
  const complete = await waitFor(() => runner.getTask(task.taskId), (value) => value.status === 'succeeded');
  assert.equal(complete.log.truncated, true);
  assert.ok(complete.log.text.startsWith('[早期日志已截断]\n'));
  assert.ok(complete.log.text.length <= 256 + '[早期日志已截断]\n'.length);
});

test('an API-provided project execution lease is internal and released after task finalization', async (context) => {
  const root = await makeProjectRoot();
  context.after(() => rm(root, { recursive: true, force: true }));
  const child = makeChild();
  const releases = [];
  let spawnOptions;
  const executionLease = {
    projectId: 'alpha',
    executionId: `execution-${'a'.repeat(32)}`,
    owner: 'pipeline',
    cacheDir: path.join(root, 'cache')
  };
  const runner = createPipelineTaskRunner({
    resolveProjectRoot: async () => root,
    materializeProjectRuntime: async () => {},
    environment: {
      Path: 'C:\\trusted-runtime',
      KA_PROJECT_EXECUTION_ID: `execution-${'b'.repeat(32)}`,
      PRIVATE_CHILD_SECRET: 'must-not-leak'
    },
    spawnImpl: (_executable, _arguments, options) => {
      spawnOptions = options;
      return child;
    },
    releaseProjectExecution: async (lease) => releases.push(lease),
    createTaskId: () => 'task-with-execution-lease'
  });

  const accepted = runner.startTask(
    { projectId: 'alpha', action: 'build-builtin-queue' },
    { executionLease }
  );
  assert.equal(JSON.stringify(accepted).includes(executionLease.executionId), false);
  await waitFor(() => runner.getTask(accepted.taskId), (task) => task.status === 'running');
  child.emit('close', 0);
  await waitFor(() => releases, (items) => items.length === 1);
  assert.equal(runner.getTask(accepted.taskId).status, 'succeeded');
  assert.deepEqual(releases, [executionLease]);
  assert.deepEqual(spawnOptions.env, {
    Path: 'C:\\trusted-runtime',
    KA_PROJECT_EXECUTION_ID: executionLease.executionId
  });
});

test('retired upstream actions cannot dispatch even with a caller-supplied bypass',()=>{
  let calls=0;
  const runner=createBasePipelineTaskRunner({resolveProjectRoot:async()=>{calls++;},materializeProjectRuntime:async()=>{},assertTaskActionEnabled:()=>{},spawnImpl:()=>{calls++;}});
  assert.deepEqual(PIPELINE_TASK_ACTIONS,['build-builtin-queue']);
  for(const action of ['split','analyze-screenplay','build-world-overview','complete-asset-visual-specs','run-full-pipeline']) {
    assert.equal(resolvePipelineActionSpec(action),null);
    assert.throws(()=>runner.startTask({projectId:'alpha',action}));
  }
  assert.equal(calls,0);
});
