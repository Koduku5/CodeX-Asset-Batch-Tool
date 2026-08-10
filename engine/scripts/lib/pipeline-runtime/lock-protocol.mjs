import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import {
  cleanText,
  isObject,
  readJsonFile,
  sha256,
  writeJsonAtomic,
} from "./runtime-core.mjs";
import { currentProjectExecutionContext } from "./execution-context.mjs";

export const PIPELINE_LOCK_PROTOCOL_VERSION = 2;

const execFileAsync = promisify(execFile);
const currentProcessStartTime = new Date(Date.now() - process.uptime() * 1000).toISOString();
const currentHost = os.hostname();
const MUTATION_GUARD_WAIT_MS = 10;
const MUTATION_GUARD_TIMEOUT_MS = 5000;
const EXECUTION_ID = /^execution-[a-f0-9]{32}$/u;
const EXECUTION_PROTECTED_LOCKS = new Set([".pipeline.lock", ".pipeline.operation.lock"]);

const makeLockError = (lock) => {
  const error = new Error(
    `已有流水线任务占用：${lock?.kind ?? "unknown"}:${lock?.key ?? "unknown"}`,
  );
  error.code = "PIPELINE_LOCKED";
  error.lock = lock;
  return error;
};

const processExists = (processId) => {
  try {
    process.kill(processId, 0);
    return true;
  } catch (error) {
    if (error?.code === "ESRCH") return false;
    return null;
  }
};

const windowsProcessStartTime = async (processId) => {
  const command = [
    "$ErrorActionPreference='Stop'",
    `$p=[System.Diagnostics.Process]::GetProcessById(${processId})`,
    "$p.StartTime.ToUniversalTime().ToString('o')",
  ].join("; ");
  try {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command],
      { encoding: "utf8", timeout: 5000, windowsHide: true },
    );
    const value = cleanText(stdout);
    return Number.isFinite(Date.parse(value)) ? value : null;
  } catch {
    return null;
  }
};

export const classifyTransientPipelineLockOwner = async (lock) => {
  if (
    lock?.protocolVersion !== PIPELINE_LOCK_PROTOCOL_VERSION ||
    lock?.leaseMode !== "transient" ||
    cleanText(lock?.host).toLocaleLowerCase() !== currentHost.toLocaleLowerCase() ||
    !Number.isInteger(lock?.processId) ||
    lock.processId < 1 ||
    !Number.isFinite(Date.parse(lock?.processStartTime))
  ) {
    return "unknown";
  }
  const exists = processExists(lock.processId);
  if (exists === false) return "dead";
  if (exists !== true) return "unknown";

  if (lock.processId === process.pid) {
    return Math.abs(Date.parse(lock.processStartTime) - Date.parse(currentProcessStartTime)) <= 5000
      ? "alive"
      : "identity_mismatch";
  }
  if (process.platform !== "win32") return "unknown";
  const actualStartTime = await windowsProcessStartTime(lock.processId);
  if (!actualStartTime) return "unknown";
  return Math.abs(Date.parse(lock.processStartTime) - Date.parse(actualStartTime)) <= 5000
    ? "alive"
    : "identity_mismatch";
};

export const readPipelineLock = async (lockPath) => {
  const lock = await readJsonFile(lockPath, {
    fallback: null,
    label: "流水线锁",
    retries: 2,
  });
  if (lock === null) return null;
  if (!isObject(lock) || !cleanText(lock.kind) || !cleanText(lock.key)) {
    throw new Error("流水线锁结构无效，禁止继续");
  }
  return lock;
};

const quarantineStaleLock = async (lockPath, expected) => {
  const current = await readPipelineLock(lockPath);
  if (!current || !cleanText(expected?.token) || current.token !== expected.token) {
    throw makeLockError(current);
  }
  const quarantinePath = `${lockPath}.stale.${expected.token}.${crypto.randomUUID()}`;
  try {
    await fs.rename(lockPath, quarantinePath);
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw makeLockError(await readPipelineLock(lockPath));
  }
  await fs.rm(quarantinePath, { force: true }).catch(() => {});
};

const executionIdForLock = (payload) => {
  const candidates = [
    payload?.executionId,
    currentProjectExecutionContext()?.executionId,
    process.env.KA_PROJECT_EXECUTION_ID,
  ];
  return candidates.find((value) => typeof value === "string" && EXECUTION_ID.test(value)) ?? null;
};

const bindProjectExecution = async (
  lockPath,
  payload,
  current = null,
  { allowAnalysisRebind = false } = {},
) => {
  if (!EXECUTION_PROTECTED_LOCKS.has(path.basename(lockPath))) return payload;
  const executionId = executionIdForLock(payload);
  const executionLock = await readPipelineLock(path.join(path.dirname(lockPath), ".pipeline.execution.lock"));
  if (!executionLock) return executionId ? { ...payload, executionId } : payload;
  if (executionLock.protocolVersion !== PIPELINE_LOCK_PROTOCOL_VERSION
    || executionLock.kind !== "project_execution"
    || executionLock.executionVersion !== 1
    || executionLock.executionId !== executionId
    || executionLock.key !== executionId) {
    throw makeLockError(executionLock);
  }
  const analysisRebindAllowed = allowAnalysisRebind
    && current?.kind === "analysis_episode"
    && executionLock.owner === "pipeline";
  if (current?.executionId && current.executionId !== executionId
    && !analysisRebindAllowed) {
    throw makeLockError(executionLock);
  }
  if (current && !current.executionId && !analysisRebindAllowed) {
    throw makeLockError(executionLock);
  }
  return { ...payload, executionId };
};

export const publishJsonExclusive = async (
  targetPath,
  value,
  { beforePublish = null, link = fs.link } = {},
) => {
  const serialized = `${JSON.stringify(value, null, 2)}\n`;
  const directory = path.dirname(targetPath);
  const candidatePath = path.join(
    directory,
    `${path.basename(targetPath)}.publish-${process.pid}-${crypto.randomUUID()}.tmp`,
  );
  await fs.mkdir(directory, { recursive: true });
  let handle = null;
  let created = false;
  try {
    handle = await fs.open(candidatePath, "wx");
    created = true;
    await handle.writeFile(serialized, "utf8");
    await handle.sync();
    await handle.close();
    handle = null;
    if (beforePublish) await beforePublish(candidatePath, targetPath);
    await link(candidatePath, targetPath);
  } finally {
    if (created) {
      try {
        await handle?.close();
      } finally {
        await fs.rm(candidatePath, { force: true });
      }
    }
  }
};

const acquirePipelineLockUncoordinated = async (
  lockPath,
  payload,
  { recoverStale = true, checkTransaction = true } = {},
) => {
  const transactionPath = path.join(path.dirname(lockPath), ".pipeline.transaction.json");
  if (checkTransaction && await fs.stat(transactionPath).then((stat) => stat.isFile()).catch(() => false)) {
    const error = new Error(
      "检测到未恢复的 Cache 写入事务；禁止接管或启动其他流水线任务，请先重跑切分/同步脚本完成恢复",
    );
    error.code = "PIPELINE_TRANSACTION_PENDING";
    throw error;
  }
  const boundPayload = await bindProjectExecution(lockPath, payload);
  const now = new Date().toISOString();
  const lock = {
    ...boundPayload,
    protocolVersion: PIPELINE_LOCK_PROTOCOL_VERSION,
    leaseMode: payload?.leaseMode === "transient" ? "transient" : "durable",
    processId: process.pid,
    processStartTime: currentProcessStartTime,
    host: currentHost,
    token: crypto.randomUUID(),
    createdAt: now,
    updatedAt: now,
  };
  await fs.mkdir(path.dirname(lockPath), { recursive: true });

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await publishJsonExclusive(lockPath, lock);
      return lock;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      const existing = await readPipelineLock(lockPath);
      if (attempt === 0 && recoverStale) {
        const state = await classifyTransientPipelineLockOwner(existing);
        if (state === "dead" || state === "identity_mismatch") {
          await quarantineStaleLock(lockPath, existing);
          continue;
        }
      }
      throw makeLockError(existing);
    }
  }
  throw makeLockError(await readPipelineLock(lockPath));
};

const releasePipelineLockUncoordinated = async (lockPath, expected) => {
  const lock = await requirePipelineLock(lockPath, expected);
  await bindProjectExecution(lockPath, expected, lock);
  if (!cleanText(lock.token)) throw new Error("流水线锁缺少释放令牌，禁止自动删除");
  await fs.unlink(lockPath);
};

const acquireMutationGuard = async (lockPath) => {
  const guardPath = path.join(path.dirname(lockPath), ".pipeline.mutation.lock");
  const deadline = Date.now() + MUTATION_GUARD_TIMEOUT_MS;
  let lastError;
  while (Date.now() <= deadline) {
    try {
      const lock = await acquirePipelineLockUncoordinated(guardPath, {
        kind: "lock_mutation",
        key: path.basename(lockPath),
        leaseMode: "transient",
      }, { checkTransaction: false });
      return { guardPath, lock };
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      if (error?.code === "PIPELINE_LOCKED") lastError = error;
      else if (await fs.stat(guardPath).then((stat) => stat.isFile()).catch(() => false)) {
        // A malformed pre-existing guard remains busy for this bounded wait;
        // it is never deleted here, and malformed target locks fail immediately.
        lastError = error;
      } else throw error;
      await new Promise((resolve) => setTimeout(resolve, MUTATION_GUARD_WAIT_MS));
    }
  }
  throw lastError ?? new Error("流水线锁变更守卫获取超时");
};

const withLockMutation = async (lockPath, operation) => {
  const guard = await acquireMutationGuard(lockPath);
  try {
    return await operation();
  } finally {
    await releasePipelineLockUncoordinated(guard.guardPath, { token: guard.lock.token });
  }
};

export const acquirePipelineLock = async (lockPath, payload, options) => (
  withLockMutation(lockPath, () => acquirePipelineLockUncoordinated(lockPath, payload, options))
);

export const rotatePipelineLock = async (lockPath, expected, payload = {}) => {
  return withLockMutation(lockPath, async () => {
    const current = await requirePipelineLock(lockPath, expected);
    const transientProjectExecution = current.leaseMode === "transient"
      && current.kind === "project_execution";
    if (current.leaseMode !== "durable" && !transientProjectExecution) {
      throw new Error("只有 durable 流水线锁允许轮换会话令牌");
    }
    const expectedExecutionId = executionIdForLock(expected);
    const boundPayload = await bindProjectExecution(
      lockPath,
      expectedExecutionId ? { ...payload, executionId: expectedExecutionId } : payload,
      current,
      { allowAnalysisRebind: true },
    );
    const now = new Date().toISOString();
    const rotated = {
      ...current,
      ...boundPayload,
      protocolVersion: PIPELINE_LOCK_PROTOCOL_VERSION,
      leaseMode: current.leaseMode,
      processId: process.pid,
      processStartTime: currentProcessStartTime,
      host: currentHost,
      token: transientProjectExecution ? current.token : crypto.randomUUID(),
      createdAt: transientProjectExecution ? current.createdAt : now,
      updatedAt: now,
      ...(transientProjectExecution ? {} : { resumedFromTokenHash: sha256(current.token) }),
    };
    await writeJsonAtomic(lockPath, rotated);
    return rotated;
  });
};

export const requirePipelineLock = async (lockPath, expected) => {
  const lock = await readPipelineLock(lockPath);
  if (!lock) throw new Error("当前任务未持有流水线锁");
  for (const [field, value] of Object.entries(expected)) {
    if (value !== undefined && lock[field] !== value) {
      throw new Error(`流水线锁不属于当前任务：${lock.kind}:${lock.key}`);
    }
  }
  return lock;
};

export const releasePipelineLock = async (lockPath, expected) => {
  return withLockMutation(lockPath, () => releasePipelineLockUncoordinated(lockPath, expected));
};
