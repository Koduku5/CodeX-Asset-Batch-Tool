import crypto from "node:crypto";
import path from "node:path";

import {
  PIPELINE_LOCK_PROTOCOL_VERSION,
  acquirePipelineLock,
  classifyTransientPipelineLockOwner,
  readPipelineLock,
  releasePipelineLockIfPresent,
  rotatePipelineLock,
} from "./lock-protocol.mjs";
import { cleanText, isObject } from "./runtime-core.mjs";
import { screenplayStoragePaths } from "../project-storage-layout.mjs";

export const PROJECT_EXECUTION_KIND = "project_execution";
export const PROJECT_EXECUTION_LOCK_NAME = ".pipeline.execution.lock";
export const PROJECT_EXECUTION_VERSION = 1;

const EXECUTION_ID = /^execution-[a-f0-9]{32}$/u;
const OWNERS = new Set(["pipeline", "builtin-imagegen", "server-operation"]);
const STATES = new Set(["queued", "prepared", "dispatching", "running"]);
const PHASES = new Set([
  "split", "analysis", "world-overview", "asset-visual-specs", "excel",
  "generation", "operation",
]);
const RENEW_FIELDS = new Set(["state", "phase", "label", "expiresAt", "action", "taskId"]);

const timestamp = (value) => typeof value === "string" && Number.isFinite(Date.parse(value))
  ? value
  : null;
const optionalText = (value, maxLength) => {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string") return undefined;
  const text = cleanText(value);
  return text && text.length <= maxLength ? text : undefined;
};
const requiredText = (value, maxLength) => optionalText(value, maxLength) ?? undefined;

export const createProjectExecutionId = () => (
  `execution-${crypto.randomUUID().replaceAll("-", "")}`
);

export const projectExecutionLockPath = (cacheDir) => (
  screenplayStoragePaths(cacheDir).executionLock
);

export function normalizeProjectExecutionLease(value) {
  const label = requiredText(value?.label, 160);
  const token = requiredText(value?.token, 128);
  const host = requiredText(value?.host, 256);
  if (!isObject(value)
    || value.protocolVersion !== PIPELINE_LOCK_PROTOCOL_VERSION
    || value.kind !== PROJECT_EXECUTION_KIND
    || value.executionVersion !== PROJECT_EXECUTION_VERSION
    || !EXECUTION_ID.test(cleanText(value.executionId))
    || value.key !== value.executionId
    || !OWNERS.has(value.owner)
    || !STATES.has(value.state)
    || !PHASES.has(value.phase)
    || !label
    || !timestamp(value.startedAt)
    || value.leaseMode !== (value.owner === "builtin-imagegen" ? "durable" : "transient")
    || !token
    || !Number.isSafeInteger(value.processId) || value.processId < 1
    || !timestamp(value.processStartTime)
    || !host
    || !timestamp(value.createdAt)
    || !timestamp(value.updatedAt)) {
    throw new Error("项目执行租约结构无效，禁止继续");
  }
  const expiresAt = value.expiresAt === null ? null : timestamp(value.expiresAt);
  const action = optionalText(value.action, 64);
  const taskId = optionalText(value.taskId, 128);
  if ((value.leaseMode === "durable") !== Boolean(expiresAt)
    || action === undefined || taskId === undefined) {
    throw new Error("项目执行租约的期限与模式不一致");
  }
  return Object.freeze({
    protocolVersion: value.protocolVersion, kind: value.kind, key: value.key,
    executionVersion: value.executionVersion, executionId: value.executionId,
    owner: value.owner, state: value.state, phase: value.phase, label,
    startedAt: value.startedAt, expiresAt, action, taskId, leaseMode: value.leaseMode,
    token, processId: value.processId, processStartTime: value.processStartTime, host,
    createdAt: value.createdAt, updatedAt: value.updatedAt,
  });
}

export const projectExecutionLeaseExpired = (lease, nowMs = Date.now()) => (
  lease.leaseMode === "durable"
  && Number.isFinite(Date.parse(lease.expiresAt))
  && Date.parse(lease.expiresAt) <= nowMs
);

export async function classifyProjectExecutionLease(lease, { nowMs = Date.now() } = {}) {
  const normalized = normalizeProjectExecutionLease(lease);
  if (projectExecutionLeaseExpired(normalized, nowMs)) return "expired";
  if (normalized.leaseMode === "durable") return "active";
  const ownerState = await classifyTransientPipelineLockOwner(normalized);
  return ownerState === "dead" || ownerState === "identity_mismatch" ? "stale" : "active";
}

export async function readProjectExecutionLease(cacheDir) {
  const value = await readPipelineLock(projectExecutionLockPath(cacheDir));
  return value === null ? null : normalizeProjectExecutionLease(value);
}

export async function acquireProjectExecutionLease(cacheDir, {
  executionId = createProjectExecutionId(),
  owner,
  state,
  phase,
  label,
  startedAt = new Date().toISOString(),
  expiresAt = null,
  action = null,
  taskId = null,
} = {}) {
  const leaseMode = owner === "builtin-imagegen" ? "durable" : "transient";
  const payload = normalizeProjectExecutionLease({
    protocolVersion: PIPELINE_LOCK_PROTOCOL_VERSION,
    kind: PROJECT_EXECUTION_KIND,
    key: executionId,
    executionVersion: PROJECT_EXECUTION_VERSION,
    executionId,
    owner,
    state,
    phase,
    label,
    startedAt,
    expiresAt: leaseMode === "durable" ? expiresAt : null,
    action,
    taskId,
    leaseMode,
    token: "validation-placeholder",
    processId: 1,
    processStartTime: startedAt,
    host: "validation-placeholder",
    createdAt: startedAt,
    updatedAt: startedAt,
  });
  const lock = await acquirePipelineLock(projectExecutionLockPath(cacheDir), {
    executionVersion: payload.executionVersion,
    kind: payload.kind,
    key: payload.key,
    executionId: payload.executionId,
    owner: payload.owner,
    state: payload.state,
    phase: payload.phase,
    label: payload.label,
    startedAt: payload.startedAt,
    expiresAt: payload.expiresAt,
    action: payload.action,
    taskId: payload.taskId,
    leaseMode,
  });
  return normalizeProjectExecutionLease(lock);
}

export async function renewProjectExecutionLease(cacheDir, expected, patch = {}) {
  if (!isObject(patch) || Object.keys(patch).some((key) => !RENEW_FIELDS.has(key))) {
    throw new Error("项目执行租约续租字段无效");
  }
  const current = await readProjectExecutionLease(cacheDir);
  if (!current
    || current.executionId !== expected.executionId
    || (expected.owner && current.owner !== expected.owner)) {
    throw new Error("项目执行租约不属于当前执行会话");
  }
  const candidate = normalizeProjectExecutionLease({ ...current, ...patch });
  const rotated = await rotatePipelineLock(
    projectExecutionLockPath(cacheDir),
    { token: current.token, kind: PROJECT_EXECUTION_KIND, key: current.executionId },
    {
      state: candidate.state,
      phase: candidate.phase,
      label: candidate.label,
      expiresAt: candidate.expiresAt,
      action: candidate.action,
      taskId: candidate.taskId,
    },
  );
  return normalizeProjectExecutionLease(rotated);
}

export async function releaseProjectExecutionLease(cacheDir, expected) {
  if (!isObject(expected) || !EXECUTION_ID.test(cleanText(expected.executionId))) {
    throw new TypeError("项目执行租约释放必须提供有效 executionId");
  }
  try {
    return await releasePipelineLockIfPresent(projectExecutionLockPath(cacheDir), {
      kind: PROJECT_EXECUTION_KIND,
      key: expected.executionId,
      executionId: expected.executionId,
      owner: expected.owner,
      token: expected.token,
    });
  } catch (error) {
    if (error?.code === "PIPELINE_LOCK_IDENTITY_MISMATCH") {
      throw new Error("项目执行租约不属于当前执行会话", { cause: error });
    }
    throw error;
  }
}
