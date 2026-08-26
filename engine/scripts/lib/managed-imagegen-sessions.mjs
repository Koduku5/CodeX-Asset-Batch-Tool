import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import path from "node:path";

import {
  acquirePipelineLock,
  readJsonFile,
  releasePipelineLock,
  writeJsonAtomic,
} from "./pipeline_runtime.mjs";

export const MANAGED_IMAGEGEN_SESSIONS_VERSION = 1;
export const MANAGED_IMAGEGEN_CONTROLLER_LEASE_MS = 120_000;
export const MANAGED_IMAGEGEN_LANES = Object.freeze([
  "generation",
  "gallery-revision",
  "gallery-derivation",
]);

const LANE_SET = new Set(MANAGED_IMAGEGEN_LANES);
const ACTIVE_STATES = new Set(["running", "accepting", "draining"]);
const EXECUTION_ID_PATTERN = /^execution-[a-f0-9]{32}$/u;
const BATCH_ID_PATTERN = /^rev-batch-[a-f0-9]{32}$/u;
const DISPATCH_ATTEMPT_ID_PATTERN = /^[a-f0-9]{32}$/u;
const MAX_PENDING_DISPATCHES = 256;
const SESSION_STATES = new Set([
  "idle", "accepting", "running", "paused", "draining",
  "completed", "isolated", "blocked", "archived",
]);
const cleanText = (value, max = 256) => {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text || text.length > max || /[\u0000-\u001f\u007f]/u.test(text)) {
    throw new Error("INVALID_MANAGED_SESSION_IDENTITY");
  }
  return text;
};
const emptyController = () => ({
  threadId: null,
  hostId: null,
  state: "idle",
  activeExecutionIds: [],
  heartbeatAt: null,
  updatedAt: null,
});
const emptyLane = () => ({
  controller: emptyController(),
  workers: [],
  pendingDispatches: [],
});
const rootIdentity = (canonicalRoot) => createHash("sha256")
  .update(canonicalRoot.toLowerCase(), "utf8")
  .digest("hex");
const managedPaths = (projectRoot) => {
  const stateRoot = path.join(projectRoot, ".ka", "state", "imagegen");
  return {
    statePath: path.join(stateRoot, "managed-sessions.v1.json"),
    lockPath: path.join(stateRoot, ".managed-sessions.lock"),
  };
};
const containedPath = (root, candidate) => {
  const relative = path.relative(root, candidate);
  return relative !== ""
    && relative !== ".."
    && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative);
};
const normalizePendingDispatch = (value, canonicalRoot) => {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || !EXECUTION_ID_PATTERN.test(value.executionId)
    || !BATCH_ID_PATTERN.test(value.batchId)
    || value.executionId.slice("execution-".length) !== value.batchId.slice("rev-batch-".length)
    || !DISPATCH_ATTEMPT_ID_PATTERN.test(value.dispatchAttemptId)
    || typeof value.ticketPath !== "string" || !path.isAbsolute(value.ticketPath)
    || value.ticketPath.includes("\0") || !containedPath(canonicalRoot, path.resolve(value.ticketPath))
    || typeof value.queuedAt !== "string" || !Number.isFinite(Date.parse(value.queuedAt))) {
    throw new Error("INVALID_MANAGED_SESSION_STORE");
  }
  return { ...value, ticketPath: path.resolve(value.ticketPath) };
};
const emptyStore = ({ projectId, identity, poolGeneration }) => ({
  version: MANAGED_IMAGEGEN_SESSIONS_VERSION,
  projectId,
  projectRootIdentity: identity,
  poolGeneration,
  updatedAt: new Date(0).toISOString(),
  lanes: Object.fromEntries(MANAGED_IMAGEGEN_LANES.map((lane) => [lane, emptyLane()])),
});
const validDate = (value) => value === null
  || (typeof value === "string" && Number.isFinite(Date.parse(value)));
const normalizeSession = (value, { worker = false } = {}) => {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || !SESSION_STATES.has(value.state)
    || !validDate(value.heartbeatAt)
    || !validDate(value.updatedAt)
    || (value.threadId !== null && typeof value.threadId !== "string")
    || (value.hostId !== null && typeof value.hostId !== "string")) {
    throw new Error("INVALID_MANAGED_SESSION_STORE");
  }
  if (value.threadId !== null) cleanText(value.threadId);
  if (value.hostId !== null) cleanText(value.hostId);
  if (!worker) {
    if (!Array.isArray(value.activeExecutionIds)
      || value.activeExecutionIds.some((id) => !/^execution-[a-f0-9]{32}$/u.test(id))) {
      throw new Error("INVALID_MANAGED_SESSION_STORE");
    }
    return { ...value, activeExecutionIds: [...new Set(value.activeExecutionIds)] };
  }
  if (!Number.isInteger(value.slot) || value.slot < 1 || value.slot > 4
    || ![value.currentExecutionId, value.currentBatchId, value.currentClaimId]
      .every((entry) => entry === null || typeof entry === "string")) {
    throw new Error("INVALID_MANAGED_SESSION_STORE");
  }
  return { ...value };
};
const normalizeStore = (value, expected) => {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || value.version !== MANAGED_IMAGEGEN_SESSIONS_VERSION
    || value.projectId !== expected.projectId
    || value.projectRootIdentity !== expected.identity
    || !Number.isSafeInteger(value.poolGeneration)
    || value.poolGeneration < 1
    || !validDate(value.updatedAt)
    || !value.lanes || typeof value.lanes !== "object") {
    throw new Error("INVALID_MANAGED_SESSION_STORE");
  }
  const lanes = {};
  for (const lane of MANAGED_IMAGEGEN_LANES) {
    const current = value.lanes[lane];
    if (!current || typeof current !== "object" || !Array.isArray(current.workers)) {
      throw new Error("INVALID_MANAGED_SESSION_STORE");
    }
    const workers = current.workers.map((entry) => normalizeSession(entry, { worker: true }));
    const pendingDispatches = (current.pendingDispatches ?? [])
      .map((entry) => normalizePendingDispatch(entry, expected.canonicalRoot));
    if (new Set(workers.map((entry) => entry.slot)).size !== workers.length) {
      throw new Error("INVALID_MANAGED_SESSION_STORE");
    }
    if (pendingDispatches.length > MAX_PENDING_DISPATCHES
      || new Set(pendingDispatches.map((entry) => entry.executionId)).size !== pendingDispatches.length
      || new Set(pendingDispatches.map((entry) => entry.dispatchAttemptId)).size !== pendingDispatches.length) {
      throw new Error("INVALID_MANAGED_SESSION_STORE");
    }
    lanes[lane] = {
      controller: normalizeSession(current.controller),
      workers: workers.sort((left, right) => left.slot - right.slot),
      pendingDispatches,
    };
  }
  return { ...value, lanes };
};

const withStore = async ({ projectRoot, projectId, poolGeneration, mutate }) => {
  const canonicalRoot = await realpath(path.resolve(projectRoot));
  const identity = rootIdentity(canonicalRoot);
  const paths = managedPaths(canonicalRoot);
  const lock = await acquirePipelineLock(paths.lockPath, {
    kind: "managed_imagegen_sessions",
    key: projectId,
    leaseMode: "transient",
  });
  try {
    const raw = await readJsonFile(paths.statePath, {
      fallback: emptyStore({ projectId, identity, poolGeneration }),
      label: "ImageGen 托管会话",
      retries: 2,
    });
    let store = normalizeStore(raw, { projectId, identity, canonicalRoot });
    if (store.poolGeneration > poolGeneration) throw new Error("STALE_POOL_GENERATION");
    if (store.poolGeneration < poolGeneration) {
      store = emptyStore({ projectId, identity, poolGeneration });
    }
    const result = await mutate(store);
    store.updatedAt = new Date().toISOString();
    await writeJsonAtomic(paths.statePath, store);
    return result;
  } finally {
    await releasePipelineLock(paths.lockPath, { token: lock.token });
  }
};

const workerRecord = (slot) => ({
  slot,
  threadId: null,
  hostId: null,
  state: "idle",
  currentExecutionId: null,
  currentBatchId: null,
  currentClaimId: null,
  heartbeatAt: null,
  updatedAt: null,
});

export const updateManagedImagegenSession = async ({
  projectRoot,
  projectId,
  lane,
  poolGeneration,
  role,
  slot = null,
  action,
  threadId = null,
  hostId = null,
  executionId,
  batchId = null,
  claimId = null,
  dispatchAttemptId = null,
  state = "running",
}) => {
  if (!LANE_SET.has(lane) || !["controller", "worker"].includes(role)
    || !["inspect", "register", "heartbeat", "terminal", "dequeue", "ack"].includes(action)
    || !Number.isSafeInteger(poolGeneration) || poolGeneration < 1
    || !EXECUTION_ID_PATTERN.test(executionId)
    || (["dequeue", "ack"].includes(action) && role !== "controller")
    || (action === "ack" && !DISPATCH_ATTEMPT_ID_PATTERN.test(dispatchAttemptId))
    || (role === "worker" && (!Number.isInteger(slot) || slot < 1 || slot > 4))) {
    throw new Error("INVALID_MANAGED_SESSION_REQUEST");
  }
  return withStore({ projectRoot, projectId, poolGeneration, mutate: async (store) => {
    const selectedLane = store.lanes[lane];
    let record;
    if (role === "controller") record = selectedLane.controller;
    else {
      record = selectedLane.workers.find((entry) => entry.slot === slot);
      if (!record) {
        record = workerRecord(slot);
        selectedLane.workers.push(record);
        selectedLane.workers.sort((left, right) => left.slot - right.slot);
      }
    }
    if (action === "inspect") return structuredClone(record);
    const nextThreadId = cleanText(threadId);
    const nextHostId = cleanText(hostId);
    const now = new Date().toISOString();
    const liveDifferentSession = record.threadId && record.hostId
      && (record.threadId !== nextThreadId || record.hostId !== nextHostId)
      && ACTIVE_STATES.has(record.state)
      && record.heartbeatAt
      && Date.parse(record.heartbeatAt) > Date.now() - MANAGED_IMAGEGEN_CONTROLLER_LEASE_MS;
    if (liveDifferentSession) throw new Error("DUPLICATE_MANAGED_SESSION");
    if (!SESSION_STATES.has(state)) throw new Error("INVALID_MANAGED_SESSION_STATE");
    record.threadId = nextThreadId;
    record.hostId = nextHostId;
    record.heartbeatAt = now;
    record.updatedAt = now;
    if (action === "dequeue") {
      const dispatch = selectedLane.pendingDispatches[0] ?? null;
      if (dispatch) {
        record.state = record.activeExecutionIds.length > 0 ? "running" : "accepting";
      } else {
        record.state = state;
      }
      return { controller: structuredClone(record), dispatch: structuredClone(dispatch) };
    }
    const pendingIndex = role === "controller"
      ? selectedLane.pendingDispatches.findIndex((entry) => entry.executionId === executionId)
      : -1;
    const pending = pendingIndex >= 0 ? selectedLane.pendingDispatches[pendingIndex] : null;
    if (role === "controller" && action === "register" && pending
      && pending.dispatchAttemptId !== dispatchAttemptId) {
      throw new Error("STALE_MANAGED_DISPATCH");
    }
    if (action === "ack") {
      if (!record.activeExecutionIds.includes(executionId)) {
        throw new Error("MANAGED_DISPATCH_NOT_REGISTERED");
      }
      if (!pending) {
        return { controller: structuredClone(record), acknowledged: false, duplicate: true };
      }
      if (pending.dispatchAttemptId !== dispatchAttemptId) {
        throw new Error("STALE_MANAGED_DISPATCH");
      }
      selectedLane.pendingDispatches.splice(pendingIndex, 1);
      record.state = record.activeExecutionIds.length > 0 ? "running" : state;
      return { controller: structuredClone(record), acknowledged: true, dispatch: structuredClone(pending) };
    }
    if (role === "controller") {
      const active = new Set(record.activeExecutionIds);
      if (action === "terminal") active.delete(executionId);
      else active.add(executionId);
      record.activeExecutionIds = [...active];
      record.state = action === "terminal" && (active.size > 0 || selectedLane.pendingDispatches.length > 0)
        ? (active.size > 0 ? "running" : "accepting")
        : state;
    } else if (action === "terminal") {
      record.state = state;
      record.currentExecutionId = null;
      record.currentBatchId = null;
      record.currentClaimId = null;
    } else {
      record.state = state;
      record.currentExecutionId = executionId;
      record.currentBatchId = batchId;
      record.currentClaimId = claimId;
    }
    return structuredClone(record);
  } });
};

export const enqueueManagedImagegenDispatch = async ({
  projectRoot,
  projectId,
  lane,
  poolGeneration = 1,
  executionId,
  batchId,
  dispatchAttemptId,
  ticketPath,
}) => {
  if (!LANE_SET.has(lane)
    || !Number.isSafeInteger(poolGeneration) || poolGeneration < 1
    || !EXECUTION_ID_PATTERN.test(executionId)
    || !BATCH_ID_PATTERN.test(batchId)
    || executionId.slice("execution-".length) !== batchId.slice("rev-batch-".length)
    || !DISPATCH_ATTEMPT_ID_PATTERN.test(dispatchAttemptId)
    || typeof ticketPath !== "string" || !path.isAbsolute(ticketPath) || ticketPath.includes("\0")) {
    throw new Error("INVALID_MANAGED_DISPATCH");
  }
  const canonicalRoot = await realpath(path.resolve(projectRoot));
  const canonicalTicket = await realpath(path.resolve(ticketPath));
  if (!containedPath(canonicalRoot, canonicalTicket)) throw new Error("INVALID_MANAGED_DISPATCH_PATH");
  return withStore({ projectRoot: canonicalRoot, projectId, poolGeneration, mutate: async (store) => {
    const selectedLane = store.lanes[lane];
    const controller = selectedLane.controller;
    const controllerHealthy = controller.threadId && controller.hostId
      && ACTIVE_STATES.has(controller.state)
      && controller.heartbeatAt
      && Date.parse(controller.heartbeatAt) > Date.now() - MANAGED_IMAGEGEN_CONTROLLER_LEASE_MS;
    const existingIndex = selectedLane.pendingDispatches
      .findIndex((entry) => entry.executionId === executionId);
    if (!controllerHealthy) {
      if (existingIndex >= 0) selectedLane.pendingDispatches.splice(existingIndex, 1);
      return { enqueued: false, reason: "controller_unavailable" };
    }
    const existing = existingIndex >= 0 ? selectedLane.pendingDispatches[existingIndex] : null;
    if (existing) {
      if (existing.batchId === batchId
        && existing.dispatchAttemptId === dispatchAttemptId
        && existing.ticketPath === canonicalTicket) {
        return {
          enqueued: true,
          duplicate: true,
          alreadyActive: controller.activeExecutionIds.includes(executionId),
          controller: structuredClone(controller),
        };
      }
      selectedLane.pendingDispatches.splice(existingIndex, 1);
    }
    if (selectedLane.pendingDispatches.length >= MAX_PENDING_DISPATCHES) {
      throw new Error("MANAGED_DISPATCH_MAILBOX_FULL");
    }
    const entry = {
      executionId,
      batchId,
      dispatchAttemptId,
      ticketPath: canonicalTicket,
      queuedAt: new Date().toISOString(),
    };
    selectedLane.pendingDispatches.push(entry);
    return {
      enqueued: true,
      duplicate: false,
      replaced: existing !== null,
      alreadyActive: controller.activeExecutionIds.includes(executionId),
      controller: structuredClone(controller),
      dispatch: structuredClone(entry),
    };
  } });
};

export const readManagedImagegenSessions = async ({
  projectRoot,
  projectId,
  poolGeneration = 1,
}) => {
  const canonicalRoot = await realpath(path.resolve(projectRoot));
  const identity = rootIdentity(canonicalRoot);
  const raw = await readJsonFile(managedPaths(canonicalRoot).statePath, {
    fallback: emptyStore({ projectId, identity, poolGeneration }),
    label: "ImageGen 托管会话",
    retries: 2,
  });
  const store = normalizeStore(raw, { projectId, identity, canonicalRoot });
  if (store.poolGeneration > poolGeneration) throw new Error("STALE_POOL_GENERATION");
  return store.poolGeneration < poolGeneration
    ? emptyStore({ projectId, identity, poolGeneration })
    : store;
};
