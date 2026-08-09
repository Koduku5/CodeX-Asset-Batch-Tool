import { randomUUID } from 'node:crypto';
import { spawn as nodeSpawn } from 'node:child_process';

import { terminateProcessTree as defaultTerminateProcessTree } from './pipeline-task/process-tree.mjs';

const ACTIVE_STATUSES = new Set(['starting', 'running', 'stopping']);

export class ApiBatchSupervisorError extends Error {
  constructor(code, message, { status = 503, cause = null } = {}) {
    super(message, { cause });
    this.name = 'ApiBatchSupervisorError';
    this.code = code;
    this.status = status;
  }
}

const timestamp = (now) => now().toISOString();

const sanitizeLog = (value, redactions) => {
  let text = String(value ?? '');
  for (const secret of redactions) text = text.split(secret).join('[REDACTED]');
  return text
    .replace(/\b(password|passwd|access[_-]?token|api[_-]?key|secret)\s*[:=]\s*\S+/giu, '$1=[REDACTED]')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, '');
};

export const createApiBatchSupervisor = ({
  spawnImpl = nodeSpawn,
  terminateProcessTree = defaultTerminateProcessTree,
  now = () => new Date(),
  createJobId = () => `api-batch-${randomUUID()}`,
  maxLogCharacters = 16 * 1024
} = {}) => {
  if (typeof spawnImpl !== 'function' || typeof terminateProcessTree !== 'function') {
    throw new TypeError('API batch process dependencies must be functions');
  }
  if (typeof now !== 'function' || typeof createJobId !== 'function') {
    throw new TypeError('API batch clock and id factory must be functions');
  }
  if (!Number.isSafeInteger(maxLogCharacters) || maxLogCharacters < 1024 || maxLogCharacters > 256 * 1024) {
    throw new TypeError('maxLogCharacters must be between 1024 and 262144');
  }
  const jobs = new Map();
  const latestByProject = new Map();
  const activeByProject = new Map();
  let shuttingDown = false;

  const appendLog = (job, chunk) => {
    job.rawLog += String(chunk ?? '');
    if (job.rawLog.length > maxLogCharacters * 2) {
      job.rawLog = job.rawLog.slice(-maxLogCharacters * 2);
      job.logTruncated = true;
    }
  };

  const publicJob = (job) => {
    const redacted = sanitizeLog(job.rawLog, job.redactions);
    const clipped = redacted.length > maxLogCharacters
      ? redacted.slice(-maxLogCharacters)
      : redacted;
    return Object.freeze({
      jobId: job.jobId,
      projectId: job.projectId,
      status: job.status,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      exitCode: job.exitCode,
      log: Object.freeze({
        text: clipped,
        truncated: job.logTruncated || redacted.length > maxLogCharacters
      })
    });
  };

  const getProjectStatus = ({ projectId }) => {
    if (typeof projectId !== 'string' || !projectId) throw new TypeError('projectId is required');
    const jobId = latestByProject.get(projectId);
    if (!jobId) {
      return Object.freeze({ projectId, status: 'idle', jobId: null, startedAt: null, finishedAt: null, exitCode: null, log: Object.freeze({ text: '', truncated: false }) });
    }
    return publicJob(jobs.get(jobId));
  };

  const start = async ({
    projectId,
    executable,
    argumentsList,
    cwd,
    env,
    redactions = []
  }) => {
    if (shuttingDown) {
      throw new ApiBatchSupervisorError('API_BATCH_STOPPING', '桌面服务正在退出，不能启动新的 API 批量任务');
    }
    if (typeof projectId !== 'string' || !projectId || typeof executable !== 'string' || !executable
      || !Array.isArray(argumentsList) || typeof cwd !== 'string' || !cwd) {
      throw new TypeError('API batch process specification is invalid');
    }
    const activeJobId = activeByProject.get(projectId);
    if (activeJobId && ACTIVE_STATUSES.has(jobs.get(activeJobId)?.status)) {
      throw new ApiBatchSupervisorError('API_BATCH_BUSY', '该项目已有无限画板 API 批量任务在运行', { status: 409 });
    }
    const jobId = createJobId();
    if (typeof jobId !== 'string' || !/^api-batch-[A-Za-z0-9-]{1,100}$/u.test(jobId) || jobs.has(jobId)) {
      throw new TypeError('createJobId() returned an invalid or duplicate id');
    }
    let resolveCompletion;
    const completion = new Promise((resolve) => { resolveCompletion = resolve; });
    const job = {
      jobId,
      projectId,
      status: 'starting',
      startedAt: null,
      finishedAt: null,
      exitCode: null,
      rawLog: '',
      logTruncated: false,
      redactions: [...new Set(redactions.filter((value) => typeof value === 'string' && value.length >= 3))]
        .sort((left, right) => right.length - left.length),
      child: null,
      completion,
      resolveCompletion,
      settled: false
    };
    const previousJobId = latestByProject.get(projectId);
    if (previousJobId && !ACTIVE_STATUSES.has(jobs.get(previousJobId)?.status)) {
      jobs.delete(previousJobId);
    }
    jobs.set(jobId, job);
    latestByProject.set(projectId, jobId);
    activeByProject.set(projectId, jobId);

    const finish = (status, exitCode, error = null) => {
      if (job.settled) return;
      job.settled = true;
      if (error) appendLog(job, `\n${error?.message || 'API 批量进程异常'}\n`);
      job.status = status;
      job.exitCode = Number.isInteger(exitCode) ? exitCode : null;
      job.finishedAt = timestamp(now);
      if (activeByProject.get(projectId) === jobId) activeByProject.delete(projectId);
      job.resolveCompletion(publicJob(job));
    };

    let child;
    try {
      child = spawnImpl(executable, argumentsList, {
        cwd,
        env,
        detached: false,
        windowsHide: true,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe']
      });
    } catch (error) {
      finish('failed', null, error);
      throw new ApiBatchSupervisorError('API_BATCH_START_FAILED', '无限画板 API 批量进程无法启动', { cause: error });
    }
    job.child = child;
    child.stdout?.on?.('data', (chunk) => appendLog(job, chunk));
    child.stderr?.on?.('data', (chunk) => appendLog(job, chunk));

    await new Promise((resolveSpawn, rejectSpawn) => {
      let startupSettled = false;
      child.once('spawn', () => {
        if (startupSettled) return;
        startupSettled = true;
        job.status = 'running';
        job.startedAt = timestamp(now);
        resolveSpawn();
      });
      child.once('error', (error) => {
        finish('failed', null, error);
        if (startupSettled) return;
        startupSettled = true;
        rejectSpawn(new ApiBatchSupervisorError(
          'API_BATCH_START_FAILED',
          '无限画板 API 批量进程无法启动',
          { cause: error }
        ));
      });
      child.once('close', (code, signal) => {
        finish(code === 0 && !signal ? 'succeeded' : 'failed', code,
          signal ? new Error(`API 批量进程被信号 ${signal} 终止`) : null);
        if (!startupSettled) {
          startupSettled = true;
          rejectSpawn(new ApiBatchSupervisorError(
            'API_BATCH_START_FAILED',
            '无限画板 API 批量进程在启动前退出'
          ));
        }
      });
    });

    return Object.freeze({ ...publicJob(job), completion });
  };

  const shutdown = async ({ timeoutMs = 1500 } = {}) => {
    shuttingDown = true;
    const active = [...activeByProject.values()].map((jobId) => jobs.get(jobId)).filter(Boolean);
    for (const job of active) {
      job.status = 'stopping';
      try {
        terminateProcessTree(job.child, { force: false });
      } catch (error) {
        appendLog(job, `\nAPI 批量进程停止失败：${error?.message || 'unknown error'}\n`);
      }
    }
    if (!active.length) return;
    const forceTimer = setTimeout(() => {
      for (const job of active) {
        if (job.settled) continue;
        try { terminateProcessTree(job.child, { force: true }); } catch {}
      }
    }, Math.max(100, Math.min(timeoutMs, 1000)));
    forceTimer.unref?.();
    await Promise.race([
      Promise.allSettled(active.map((job) => job.completion)),
      new Promise((resolve) => setTimeout(resolve, timeoutMs))
    ]);
    clearTimeout(forceTimer);
  };

  return Object.freeze({ start, getProjectStatus, shutdown });
};
