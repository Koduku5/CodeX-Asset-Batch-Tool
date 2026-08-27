import { randomUUID } from 'node:crypto';
import { spawn as nodeSpawn } from 'node:child_process';
import {
  DEFAULT_SOFTWARE_SKILLS_REGISTRY_PATH,
  PIPELINE_TASK_ACTIONS,
  pipelinePhaseForTaskAction,
  resolvePipelineActionSpec
} from './pipeline-task/action-specs.mjs';
import {
  authorizeSnapshotPlannedTask,
  requiresSnapshotTaskPlanning
} from './pipeline-task/snapshot-task-authorization.mjs';
import { getSnapshot as readWorkbenchSnapshotDefault } from './workbench-snapshot.mjs';
import {
  ACTIVE_STATUSES,
  DEFAULT_MAX_LOG_CHARACTERS,
  DEFAULT_MAX_RETAINED_TASKS,
  PipelineTaskRunnerError,
  assertProjectId,
  assertStartInput,
  attachOutput,
  boundedInteger,
  isoTimestamp,
  publicTask,
  safeChildEnvironment,
  samePath
} from './pipeline-task/contracts.mjs';
import {
  ANALYSIS_RESUME_ACTIONS,
  canonicalSoftwareScriptsRoot,
  canonicalSoftwareSkillsRegistryPath,
  canonicalProjectRoot,
  normalizeSoftwareSkillsRegistryPath,
  resumableAnalysisEpisode,
  resolveRuntimeFile,
  rootPathFromResolution,
  unresolvedPendingAssetCount
} from './pipeline-task/runtime-resolution.mjs';
import { readCodexRuntimeConfig } from './codex-runtime-config.mjs';
import {
  projectExecutionChildEnvironment,
  runWithProjectExecutionContext
} from '../../engine/scripts/lib/pipeline_runtime.mjs';
import {
  terminateProcessTree as defaultTerminateProcessTree,
  waitForProcessTreeTermination
} from './pipeline-task/process-tree.mjs';
import { assertUpstreamPipelineActionEnabled } from './pipeline-task/upstream-pipeline-gate.mjs';

export { DEFAULT_SOFTWARE_SKILLS_REGISTRY_PATH, PIPELINE_TASK_ACTIONS };
export { PipelineTaskRunnerError } from './pipeline-task/contracts.mjs';

const EXECUTION_ID = /^execution-[a-f0-9]{32}$/u;

export function createPipelineTaskRunner({
  resolveProjectRoot,
  materializeProjectRuntime,
  softwareSkillsRegistryPath = DEFAULT_SOFTWARE_SKILLS_REGISTRY_PATH,
  spawnImpl = nodeSpawn,
  now = () => new Date(),
  createTaskId = () => `task-${randomUUID()}`,
  maxLogCharacters,
  maxRetainedTasks,
  readRuntimeConfig = readCodexRuntimeConfig,
  readWorkbenchSnapshot = readWorkbenchSnapshotDefault,
  environment = process.env,
  terminateProcessTree = defaultTerminateProcessTree,
  releaseProjectExecution = async () => {},
  renewProjectExecution = async (context) => context,
  withProjectExecution = async (_projectId, operation) => operation(),
  withProjectDeletionExecution = async (_projectId, operation) => operation(),
  withApiBatchExecution = async (_projectId, _apiBatchOperation, operation) => operation(),
  withExternalAssetRegistrationExecution = async (_projectId, operation) => operation(),
  assertTaskActionEnabled = assertUpstreamPipelineActionEnabled
} = {}) {
  if (typeof resolveProjectRoot !== 'function') throw new TypeError('resolveProjectRoot must be a function');
  if (typeof materializeProjectRuntime !== 'function') throw new TypeError('materializeProjectRuntime must be a function');
  if (typeof spawnImpl !== 'function') throw new TypeError('spawnImpl must be a function');
  if (typeof readRuntimeConfig !== 'function') throw new TypeError('readRuntimeConfig must be a function');
  if (typeof readWorkbenchSnapshot !== 'function') throw new TypeError('readWorkbenchSnapshot must be a function');
  if (typeof terminateProcessTree !== 'function') throw new TypeError('terminateProcessTree must be a function');
  if (typeof releaseProjectExecution !== 'function' || typeof renewProjectExecution !== 'function'
    || typeof withProjectExecution !== 'function'
    || typeof withProjectDeletionExecution !== 'function'
    || typeof withApiBatchExecution !== 'function'
    || typeof withExternalAssetRegistrationExecution !== 'function') {
    throw new TypeError('project execution coordination functions must be functions');
  }
  if (typeof assertTaskActionEnabled !== 'function') {
    throw new TypeError('assertTaskActionEnabled must be a function');
  }
  if (typeof now !== 'function' || typeof createTaskId !== 'function') throw new TypeError('clock and task id factory must be functions');
  const configuredSoftwareSkillsRegistryPath = normalizeSoftwareSkillsRegistryPath(
    softwareSkillsRegistryPath
  );
  const logLimit = boundedInteger(maxLogCharacters, DEFAULT_MAX_LOG_CHARACTERS, 256, 64 * 1024, 'maxLogCharacters');
  const taskLimit = boundedInteger(maxRetainedTasks, DEFAULT_MAX_RETAINED_TASKS, 8, 2048, 'maxRetainedTasks');
  const tasks = new Map();
  const activeByProject = new Map();
  const projectOperationLocks = new Set();
  let shuttingDown = false;

  const appendLog = (task, chunk) => {
    task.rawLog += String(chunk ?? '');
    const rawLimit = logLimit * 4;
    if (task.rawLog.length > rawLimit) {
      task.rawLog = task.rawLog.slice(-rawLimit);
      task.rawLogTruncated = true;
    }
  };

  const pruneFinishedTasks = () => {
    if (tasks.size < taskLimit) return;
    for (const [taskId, task] of tasks) {
      if (tasks.size < taskLimit) break;
      if (!ACTIVE_STATUSES.has(task.status)) tasks.delete(taskId);
    }
  };

  const finalize = (task, status, exitCode) => {
    if (!ACTIVE_STATUSES.has(task.status)) return;
    task.status = status;
    task.exitCode = Number.isInteger(exitCode) ? exitCode : null;
    task.finishedAt = isoTimestamp(now);
    if (activeByProject.get(task.projectId) === task.taskId) activeByProject.delete(task.projectId);
  };

  const prepareFinalization = (task, status, exitCode) => {
    if (!ACTIVE_STATUSES.has(task.status)) return;
    task.pendingFinalization = { status, exitCode };
    if (status === 'paused') task.status = 'pausing';
  };

  const terminateChild = (task, child) => {
    if (!child || typeof child.kill !== 'function') return;
    let termination;
    try {
      termination = terminateProcessTree(child, { force: false });
    } catch (error) {
      appendLog(task, `\n任务进程未能正常停止：${error?.message || 'unknown error'}\n`);
    }
    task.terminationPromise = waitForProcessTreeTermination(termination);
    const forceTimer = setTimeout(() => {
      if (task.child !== child) return;
      let forcedTermination;
      try {
        forcedTermination = terminateProcessTree(child, { force: true });
      } catch {
        // The process may already have exited between the identity check and kill.
      }
      task.terminationPromise = Promise.allSettled([
        task.terminationPromise,
        waitForProcessTreeTermination(forcedTermination)
      ]);
    }, 500);
    forceTimer.unref?.();
  };

  const waitForTaskTermination = async (task) => {
    let pending = task.terminationPromise;
    while (pending) {
      await pending.catch(() => {});
      if (task.terminationPromise === pending) return;
      pending = task.terminationPromise;
    }
  };

  const pauseInternal = (task, message) => {
    if (!ACTIVE_STATUSES.has(task.status)) return;
    task.pauseRequested = true;
    appendLog(task, `\n${message}\n`);
    const child = task.child;
    task.status = 'pausing';
    if (child) terminateChild(task, child);
  };

  const executeCommand = (task, command) => {
    const commandPromise = new Promise((resolveCommand, rejectCommand) => {
      let child;
      try {
        child = spawnImpl(command.executable, command.arguments, {
          cwd: command.cwd,
          env: projectExecutionChildEnvironment(safeChildEnvironment(environment)),
          shell: false,
          detached: process.platform !== 'win32',
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe']
        });
      } catch (error) {
        rejectCommand(new PipelineTaskRunnerError(
          'TASK_START_FAILED',
          `任务进程启动失败：${error?.message || 'unknown error'}`,
          { status: 503 }
        ));
        return;
      }
      if (!child || typeof child.once !== 'function') {
        rejectCommand(new PipelineTaskRunnerError('TASK_START_FAILED', '任务进程启动失败', { status: 503 }));
        return;
      }
      attachOutput(child.stdout, (chunk) => appendLog(task, chunk));
      attachOutput(child.stderr, (chunk) => appendLog(task, chunk));
      let settled = false;
      const settle = async (succeeded, exitCode, error) => {
        if (settled) return;
        settled = true;
        if (error) appendLog(task, `\n${error.message || '任务进程异常'}\n`);
        await waitForTaskTermination(task);
        resolveCommand({ succeeded, exitCode: Number.isInteger(exitCode) ? exitCode : null });
      };
      task.child = child;
      child.once('error', (error) => void settle(false, null, error));
      child.once('close', (code) => void settle(code === 0, code));
      if (task.status === 'queued') {
        task.status = 'running';
        task.startedAt = isoTimestamp(now);
      }
      if (task.pauseRequested) terminateChild(task, child);
    });
    task.commandPromise = commandPromise;
    return commandPromise.finally(() => {
      task.child = null;
      task.commandPromise = null;
      task.terminationPromise = null;
    });
  };

  const run = async (task) => {
    try {
      if (task.pauseRequested) return;
      if (task.executionLease) {
        if (task.executionLease.owner !== 'pipeline'
          || !EXECUTION_ID.test(task.executionLease.executionId ?? '')
          || (task.executionLease.projectId !== undefined
            && task.executionLease.projectId !== task.projectId)) {
          throw new PipelineTaskRunnerError(
            'PROJECT_EXECUTION_INVALID',
            '项目执行租约与当前流水线任务不匹配',
            { status: 409 }
          );
        }
        task.executionLease = await renewProjectExecution(task.executionLease, {
          state: 'queued',
          taskId: task.taskId
        });
      }
      const initialRoot = await canonicalProjectRoot(rootPathFromResolution(
        await resolveProjectRoot(task.projectId)
      ));
      const materializedRuntime = await materializeProjectRuntime({
        projectId: task.projectId,
        projectRoot: initialRoot
      });
      const verifiedRoot = await canonicalProjectRoot(rootPathFromResolution(
        await resolveProjectRoot(task.projectId)
      ));
      if (!samePath(initialRoot, verifiedRoot)) {
        throw new PipelineTaskRunnerError('PROJECT_ROOT_CHANGED', '项目运行目录在准备期间发生变化', { status: 409 });
      }
      task.projectRoot = verifiedRoot;
      const softwareScriptsRoot = await canonicalSoftwareScriptsRoot(
        materializedRuntime?.scriptsRoot,
        verifiedRoot
      );
      const resumeAnalysisEpisode = ANALYSIS_RESUME_ACTIONS.has(task.action)
        ? await resumableAnalysisEpisode(verifiedRoot)
        : null;
      const sequenceSnapshot = requiresSnapshotTaskPlanning(task.action)
        ? await readWorkbenchSnapshot(verifiedRoot)
        : null;
      if (sequenceSnapshot) authorizeSnapshotPlannedTask({ task, snapshot: sequenceSnapshot });
      const pipelinePhase = sequenceSnapshot?.pipeline?.phase;
      const analysisStage = Array.isArray(sequenceSnapshot?.pipeline?.stages)
        ? sequenceSnapshot.pipeline.stages.find((stage) => stage?.id === 'analysis')
        : null;
      const resetInterruptedAnalysis = pipelinePhase === 'analysis'
        && analysisStage?.state === 'active'
        && !Number.isInteger(resumeAnalysisEpisode);
      const spec = resolvePipelineActionSpec(task.action, {
        pipelinePhase,
        resetInterruptedAnalysis
      });
      if (!spec) {
        throw new PipelineTaskRunnerError(
          'PIPELINE_NOT_STARTABLE',
          '当前项目阶段不允许重新启动完整流水线',
          { status: 409 }
        );
      }
      task.runtimeConfig = spec.requiresSoftwareSkills ? await readRuntimeConfig() : null;
      const runtimeFiles = [];
      for (const segments of spec.requiredFiles) {
        runtimeFiles.push(await resolveRuntimeFile(verifiedRoot, segments, softwareScriptsRoot));
      }
      const softwareSkillsRegistry = spec.requiresSoftwareSkills
        ? await canonicalSoftwareSkillsRegistryPath(
          configuredSoftwareSkillsRegistryPath,
          verifiedRoot
        )
        : null;
      if (Number.isInteger(resumeAnalysisEpisode)) {
        appendLog(task, `检测到第 ${resumeAnalysisEpisode} 集分析恢复状态，跳过剧本拆分并继续逐集分析\n`);
      }
      const commands = spec.makeCommands(verifiedRoot, runtimeFiles, softwareSkillsRegistry, {
        workbookEpisodeStart: task.workbookEpisodeStart,
        workbookEpisodeEnd: task.workbookEpisodeEnd,
        workbookAssetTypes: task.workbookAssetTypes,
        runtimeConfig: task.runtimeConfig,
        resumeAnalysisEpisode,
        softwareScriptsRoot
      });
      const initialExecutionPhase = commands.find((command) => command.pipelineStage)?.pipelineStage
        ?? pipelinePhaseForTaskAction(task.action);
      if (task.executionLease && initialExecutionPhase) {
        task.executionLease = await renewProjectExecution(task.executionLease, {
          state: 'running',
          phase: initialExecutionPhase,
          taskId: task.taskId
        });
      }
      for (const command of commands) {
        if (task.pauseRequested) return;
        if (task.executionLease && command.pipelineStage
          && task.executionLease.phase !== command.pipelineStage) {
          task.executionLease = await renewProjectExecution(task.executionLease, {
            state: 'running',
            phase: command.pipelineStage,
            taskId: task.taskId
          });
        }
        if (command.checkpoint === 'pending-assets') {
          const pendingCount = await unresolvedPendingAssetCount(verifiedRoot);
          if (pendingCount > 0) {
            appendLog(task, `检测到 ${pendingCount} 项待确认资产；已完成全部单集分析和世界观总览，流水线在资产设定与制表前安全等待人工确认。\n`);
            prepareFinalization(task, 'paused', null);
            return;
          }
          continue;
        }
        const result = await executeCommand(task, command);
        if (task.pauseRequested) return;
        if (!result.succeeded) {
          prepareFinalization(task, 'failed', result.exitCode);
          return;
        }
      }
      prepareFinalization(task, 'succeeded', 0);
    } catch (error) {
      if (task.pauseRequested) return;
      appendLog(task, `${error?.message || '任务准备失败'}\n`);
      prepareFinalization(task, 'failed', null);
    } finally {
      if (task.pauseRequested) prepareFinalization(task, 'paused', null);
      if (task.executionLease) {
        const executionLease = task.executionLease;
        task.executionLease = null;
        try {
          await releaseProjectExecution(executionLease);
        } catch (error) {
          appendLog(task, `项目执行租约释放失败：${error?.message || 'unknown error'}\n`);
        }
      }
      const finalization = task.pendingFinalization;
      task.pendingFinalization = null;
      if (finalization) finalize(task, finalization.status, finalization.exitCode);
    }
  };

  const startTask = (input, { executionLease = null } = {}) => {
    const {
      projectId, action, workbookEpisodeStart, workbookEpisodeEnd, workbookAssetTypes
    } = assertStartInput(input);
    assertTaskActionEnabled(action);
    if (shuttingDown) {
      throw new PipelineTaskRunnerError('TASK_RUNNER_STOPPING', '软件正在退出，不能启动新任务', { status: 503 });
    }
    if (activeByProject.has(projectId) || projectOperationLocks.has(projectId)) {
      throw new PipelineTaskRunnerError('PROJECT_TASK_BUSY', '该项目已有任务正在运行', { status: 409 });
    }
    pruneFinishedTasks();
    if (tasks.size >= taskLimit) {
      throw new PipelineTaskRunnerError('TASK_HISTORY_FULL', '任务记录已满，请稍后重试', { status: 503 });
    }
    const taskId = createTaskId();
    if (typeof taskId !== 'string' || !/^task-[A-Za-z0-9-]{1,80}$/u.test(taskId) || tasks.has(taskId)) {
      throw new TypeError('createTaskId() returned an invalid or duplicate task id');
    }
    const task = {
      taskId,
      projectId,
      action,
      workbookEpisodeStart,
      workbookEpisodeEnd,
      workbookAssetTypes,
      status: 'queued',
      queuedAt: isoTimestamp(now),
      startedAt: null,
      finishedAt: null,
      exitCode: null,
      rawLog: '',
      rawLogTruncated: false,
      projectRoot: null,
      runtimeConfig: null,
      pauseRequested: false,
      child: null,
      commandPromise: null,
      terminationPromise: null,
      runPromise: null,
      pendingFinalization: null,
      executionLease
    };
    tasks.set(taskId, task);
    activeByProject.set(projectId, taskId);
    task.runPromise = Promise.resolve().then(() => task.executionLease
      ? runWithProjectExecutionContext(task.executionLease, () => run(task))
      : run(task));
    return publicTask(task, logLimit);
  };

  const getTask = (taskId) => {
    if (typeof taskId !== 'string' || !/^task-[A-Za-z0-9-]{1,80}$/u.test(taskId)) {
      throw new PipelineTaskRunnerError('INVALID_TASK_ID', '任务编号格式无效');
    }
    const task = tasks.get(taskId);
    if (!task) throw new PipelineTaskRunnerError('TASK_NOT_FOUND', '任务不存在', { status: 404 });
    return publicTask(task, logLimit);
  };

  const listTasks = ({ projectId } = {}) => {
    const selectedProjectId = projectId === undefined ? null : assertProjectId(projectId);
    return [...tasks.values()]
      .filter((task) => !selectedProjectId || task.projectId === selectedProjectId)
      .map((task) => publicTask(task, logLimit));
  };

  const pauseTask = async (taskId) => {
    if (typeof taskId !== 'string' || !/^task-[A-Za-z0-9-]{1,80}$/u.test(taskId)) {
      throw new PipelineTaskRunnerError('INVALID_TASK_ID', '任务编号格式无效');
    }
    const task = tasks.get(taskId);
    if (!task) throw new PipelineTaskRunnerError('TASK_NOT_FOUND', '任务不存在', { status: 404 });
    const preparation = task.child ? null : task.runPromise;
    pauseInternal(task, '任务已由用户暂停');
    if (preparation && activeByProject.get(task.projectId) === task.taskId) {
      let timeout;
      await Promise.race([
        preparation.catch(() => {}),
        new Promise((resolveTimeout) => {
          timeout = setTimeout(resolveTimeout, 5000);
          timeout.unref?.();
        })
      ]);
      clearTimeout(timeout);
    }
    return publicTask(task, logLimit);
  };

  const shutdown = async ({ timeoutMs = 600 } = {}) => {
    shuttingDown = true;
    for (const task of tasks.values()) {
      pauseInternal(task, '软件正在退出，任务已安全中断');
    }
    const pending = [...tasks.values()].map((task) => task.runPromise).filter(Boolean);
    if (pending.length) {
      await Promise.race([
        Promise.allSettled(pending),
        new Promise((resolveTimeout) => setTimeout(resolveTimeout, timeoutMs))
      ]);
    }
    for (const task of tasks.values()) {
      if (task.child) terminateChild(task, task.child);
    }
  };

  const hasActiveTask = (projectId) => {
    const selectedProjectId = assertProjectId(projectId);
    return activeByProject.has(selectedProjectId) || projectOperationLocks.has(selectedProjectId);
  };

  const withProjectGate = async (projectId, operation, execute, executionMetadata) => {
    const selectedProjectId = assertProjectId(projectId);
    if (typeof operation !== 'function') throw new TypeError('operation must be a function');
    if (activeByProject.has(selectedProjectId) || projectOperationLocks.has(selectedProjectId)) {
      throw new PipelineTaskRunnerError('PROJECT_TASK_BUSY', '该项目已有任务正在运行', { status: 409 });
    }
    projectOperationLocks.add(selectedProjectId);
    try {
      return await execute(selectedProjectId, operation, executionMetadata);
    } finally {
      projectOperationLocks.delete(selectedProjectId);
    }
  };

  const withProjectIdle = (projectId, operation, executionMetadata) => withProjectGate(
    projectId, operation, withProjectExecution, executionMetadata
  );
  const withProjectDeletion = (projectId, operation) => withProjectGate(
    projectId, operation, withProjectDeletionExecution
  );
  const withApiBatchIdle = (projectId, apiBatchOperation, operation) => withProjectGate(
    projectId, operation,
    (selectedProjectId, selectedOperation) => withApiBatchExecution(
      selectedProjectId, apiBatchOperation, selectedOperation
    )
  );
  const withExternalAssetRegistration = (projectId, operation) => withProjectGate(
    projectId, operation, withExternalAssetRegistrationExecution
  );
  const withBatchConfigurationMutation = (projectId, operation) => withProjectGate(
    projectId,
    operation,
    async (_selectedProjectId, selectedOperation) => selectedOperation()
  );

  return Object.freeze({
    startTask, getTask, listTasks, pauseTask, shutdown, hasActiveTask,
    withProjectIdle, withProjectDeletion, withApiBatchIdle, withExternalAssetRegistration,
    withBatchConfigurationMutation
  });
}
