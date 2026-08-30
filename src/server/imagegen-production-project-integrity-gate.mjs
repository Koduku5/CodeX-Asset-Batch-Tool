import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, unlink } from 'node:fs/promises';
import { hostname } from 'node:os';
import { dirname, isAbsolute, resolve } from 'node:path';

import {
  normalizeRecoveryFenceV1,
  recoveryFenceV1Equals
} from './imagegen-recovery/contracts.mjs';
import { writeJsonFileAtomic } from './storage/atomic-json-file.mjs';
import {
  quarantinedResultSha256,
  validateQuarantinedResult
} from './builtin-generation/quarantined-result-contract.mjs';
import {
  createProjectIntegrityRecheck,
  createProjectIntegrityRecheckDecision
} from './imagegen-production-project-integrity-recheck.mjs';
import {
  createProjectIntegrityUpgradeStore
} from './imagegen-production-project-integrity-upgrade-store.mjs';
import {
  createPendingRecheckUpgradeReconciler
} from './imagegen-production-project-integrity-upgrade-reconcile.mjs';
import {
  classifyTransientPipelineLockOwner,
  publishJsonExclusive,
  readPipelineLock
} from '../../engine/scripts/lib/pipeline-runtime/lock-protocol.mjs';

const STORE_VERSION = 1;
const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,255}$/u;
const SHA256 = /^[a-f0-9]{64}$/u;
const LOCK_RETRY_LIMIT = 500;
const LOCK_RETRY_DELAY_MS = 10;
const PROCESS_START_TIME = new Date(Date.now() - process.uptime() * 1000).toISOString();
const wait = (milliseconds) => new Promise((settle) => setTimeout(settle, milliseconds));
const localFailStopsByStore = new Map();

const canonicalFile = (value) => {
  if (typeof value !== 'string' || !value || !isAbsolute(value) || value.includes('\0')) {
    throw new TypeError('project integrity gate file must be an absolute path');
  }
  const normalized = resolve(value);
  if (normalized !== value) throw new TypeError('project integrity gate file must be canonical');
  return normalized;
};

const projectId = (value) => {
  if (typeof value !== 'string' || !PROJECT_ID.test(value)) {
    throw new TypeError('project integrity gate projectId is invalid');
  }
  return value;
};

const canonicalTime = (value) => {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) {
    throw new TypeError('project integrity gate timestamp is invalid');
  }
  const normalized = new Date(value).toISOString();
  if (normalized !== value) throw new TypeError('project integrity gate timestamp is not canonical');
  return normalized;
};

const safeText = (value, label, maximum = 500) => {
  if (typeof value !== 'string' || !value || value.length > maximum
    || /[\u0000-\u001f\u007f-\u009f]/u.test(value)) {
    throw new TypeError(`${label} is invalid`);
  }
  return value;
};

const validateEntry = (value, expectedProjectId) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).sort().join('\0') !== [
      'blockedAt', 'fullFence', 'quarantinedResultSha256', 'reasonCode'
    ].sort().join('\0')) {
    throw new TypeError('project integrity gate entry is invalid');
  }
  const fullFence = normalizeRecoveryFenceV1(value.fullFence);
  if (fullFence.projectId !== expectedProjectId) {
    throw new TypeError('project integrity gate entry crossed its project scope');
  }
  if (!SHA256.test(value.quarantinedResultSha256)) {
    throw new TypeError('project integrity gate quarantine fingerprint is invalid');
  }
  return Object.freeze({
    fullFence,
    reasonCode: safeText(value.reasonCode, 'project integrity gate reasonCode', 256),
    quarantinedResultSha256: value.quarantinedResultSha256,
    blockedAt: canonicalTime(value.blockedAt)
  });
};

const validateStore = (value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).sort().join('\0') !== ['projects', 'version'].sort().join('\0')
    || value.version !== STORE_VERSION
    || !value.projects || typeof value.projects !== 'object' || Array.isArray(value.projects)) {
    throw new TypeError('project integrity gate store is invalid');
  }
  const projects = {};
  for (const [id, entry] of Object.entries(value.projects)) {
    projects[projectId(id)] = validateEntry(entry, id);
  }
  return Object.freeze({ version: STORE_VERSION, projects: Object.freeze(projects) });
};

const emptyStore = () => Object.freeze({ version: STORE_VERSION, projects: Object.freeze({}) });

const nowIso = (now) => {
  const value = now();
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new TypeError('now must return a valid Date');
  }
  return value.toISOString();
};

export const createImagegenProductionProjectIntegrityGate = ({
  storeFile,
  closeProjectAdmission = async () => undefined,
  openProjectAdmission = async () => undefined,
  activateProjectAdmission = async () => undefined,
  writeJsonFileAtomicImpl = writeJsonFileAtomic,
  now = () => new Date()
} = {}) => {
  const target = canonicalFile(storeFile);
  if (typeof closeProjectAdmission !== 'function' || typeof openProjectAdmission !== 'function'
    || typeof activateProjectAdmission !== 'function'
    || typeof writeJsonFileAtomicImpl !== 'function' || typeof now !== 'function') {
    throw new TypeError('project integrity gate dependencies are invalid');
  }
  let serial = Promise.resolve();
  const localFailStops = localFailStopsByStore.get(target) ?? new Set();
  localFailStopsByStore.set(target, localFailStops);
  const pendingActivations = new Map();
  const lockFile = `${target}.mutation.lock`;
  const withStoreFileLock = async (operation) => {
    await mkdir(dirname(target), { recursive: true });
    let acquired = null;
    let lastBusy = null;
    for (let attempt = 0; attempt < LOCK_RETRY_LIMIT; attempt += 1) {
      const timestamp = new Date().toISOString();
      const candidate = {
        protocolVersion: 2,
        leaseMode: 'transient',
        kind: 'imagegen_project_integrity_gate',
        key: target,
        processId: process.pid,
        processStartTime: PROCESS_START_TIME,
        host: hostname(),
        token: randomUUID(),
        createdAt: timestamp,
        updatedAt: timestamp
      };
      try {
        await publishJsonExclusive(lockFile, candidate, { forceLink: true });
        acquired = candidate;
        break;
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
        let existing = null;
        try {
          existing = await readPipelineLock(lockFile);
        } catch {
          lastBusy = error;
          await wait(LOCK_RETRY_DELAY_MS);
          continue;
        }
        const ownerState = await classifyTransientPipelineLockOwner(existing);
        if (ownerState === 'dead' || ownerState === 'identity_mismatch') {
          const quarantinePath = `${lockFile}.stale.${existing.token}.${randomUUID()}`;
          try {
            await rename(lockFile, quarantinePath);
            await rm(quarantinePath, { force: true }).catch(() => {});
            continue;
          } catch (staleError) {
            if (staleError?.code === 'ENOENT') continue;
          }
        }
        lastBusy = error;
        await wait(LOCK_RETRY_DELAY_MS);
      }
    }
    if (acquired === null) {
      const error = new Error('project integrity gate store is busy');
      error.code = 'PROJECT_INTEGRITY_GATE_BUSY';
      if (lastBusy) error.cause = lastBusy;
      throw error;
    }
    try {
      return await operation();
    } finally {
      const current = await readPipelineLock(lockFile);
      if (current?.token !== acquired.token) {
        const error = new Error('project integrity gate lock identity changed');
        error.code = 'PROJECT_INTEGRITY_GATE_LOCK_LOST';
        throw error;
      }
      await unlink(lockFile);
    }
  };
  const exclusively = (operation) => {
    const current = serial.catch(() => {}).then(() => withStoreFileLock(operation));
    serial = current;
    return current;
  };
  const readStore = async () => {
    let bytes;
    try {
      bytes = await readFile(target, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return emptyStore();
      throw error;
    }
    return validateStore(JSON.parse(bytes));
  };
  const writeStore = async (store) => {
    await mkdir(dirname(target), { recursive: true });
    await writeJsonFileAtomicImpl(target, store);
  };

  const readDurableProjectGate = async ({ projectId: inputProjectId } = {}) => {
    const id = projectId(inputProjectId);
    const store = await exclusively(readStore);
    return Object.hasOwn(store.projects, id);
  };

  const readProjectGate = async ({ projectId: inputProjectId } = {}) => {
    const id = projectId(inputProjectId);
    if (localFailStops.has(id)) return true;
    return readDurableProjectGate({ projectId: id });
  };

  const inspectProjectGate = async ({ projectId: inputProjectId } = {}) => {
    const id = projectId(inputProjectId);
    const store = await exclusively(readStore);
    return store.projects[id] ?? null;
  };

  const normalizeProjectBlock = ({ fullFence: rawFence, reasonCode, quarantinedResult } = {}) => {
    const fence = normalizeRecoveryFenceV1(rawFence);
    const id = projectId(fence.projectId);
    const fixedReason = safeText(reasonCode, 'project integrity gate reasonCode', 256);
    const normalizedResult = validateQuarantinedResult(quarantinedResult);
    const fingerprint = quarantinedResultSha256(normalizedResult);
    return Object.freeze({
      fence,
      id,
      fixedReason,
      fingerprint,
      quarantinedResult: normalizedResult
    });
  };
  const upgradeStore = createProjectIntegrityUpgradeStore({
    storeFile: `${target}.recheck-upgrades.v1.json`,
    normalizeProjectBlock,
    writeJsonFileAtomic: writeJsonFileAtomicImpl
  });
  const assertNoUpgradePendingWhileLocked = async (id) => {
    const upgrades = await upgradeStore.read();
    if (upgrades.projects[id] !== undefined) {
      const error = new Error('project integrity blocker upgrade requires reconciliation');
      error.code = 'PROJECT_INTEGRITY_GATE_UPGRADE_PENDING';
      throw error;
    }
  };

  // The caller may already hold the project gate while an irreversible
  // publication discovers a formal conflict. Keep this primitive lock-local
  // so that the clear check and durable blocker have no release/reacquire gap.
  const persistProjectBlockWhileLocked = async (normalized) => {
    const { fence, id, fixedReason, fingerprint } = normalized;
    const store = await readStore();
    const existing = store.projects[id] ?? null;
    if (existing !== null) {
      if (!recoveryFenceV1Equals(existing.fullFence, fence)
        || existing.reasonCode !== fixedReason
        || existing.quarantinedResultSha256 !== fingerprint) {
        const error = new Error('project integrity gate conflicts with an existing blocker');
        error.code = 'PROJECT_INTEGRITY_GATE_CONFLICT';
        throw error;
      }
      return false;
    }
    await writeStore({
      version: STORE_VERSION,
      projects: {
        ...store.projects,
        [id]: {
          fullFence: fence,
          reasonCode: fixedReason,
          quarantinedResultSha256: fingerprint,
          blockedAt: nowIso(now)
        }
      }
    });
    return true;
  };

  const closeProjectAdmissionWhileLocked = async ({ id, fence }) => {
    try {
      await closeProjectAdmission({ projectId: id, fullFence: fence });
    } catch (cause) {
      const error = new Error(
        'durable project integrity blocker could not close local scheduler admission',
        { cause }
      );
      error.code = 'PROJECT_INTEGRITY_ADMISSION_CLOSE_FAILED';
      error.projectIntegrityBlockPersisted = true;
      throw error;
    }
  };

  const blockProjectWhileLocked = async (normalized) => {
    const changed = await persistProjectBlockWhileLocked(normalized);
    // Persistence is the commit point. Keep the cross-process gate lock
    // through admission closure so a verified clear cannot overtake this
    // side effect. A closure failure still leaves the durable blocker and
    // an exact retry will attempt closure again.
    await closeProjectAdmissionWhileLocked(normalized);
    return changed;
  };

  const blockProject = async (input = {}) => {
    const normalized = normalizeProjectBlock(input);
    localFailStops.add(normalized.id);
    return exclusively(() => blockProjectWhileLocked(normalized));
  };

  const clearAfterVerifiedRecheck = async ({
    projectId: inputProjectId,
    fullFence: rawFence,
    quarantinedResult
  } = {}) => {
    const id = projectId(inputProjectId);
    const fence = normalizeRecoveryFenceV1(rawFence);
    if (fence.projectId !== id) throw new TypeError('project gate clear crossed project scope');
    const fingerprint = quarantinedResultSha256(quarantinedResult);
    const existing = await exclusively(async () => {
      await assertNoUpgradePendingWhileLocked(id);
      const store = await readStore();
      const blocked = store.projects[id] ?? null;
      if (blocked === null) return null;
      if (!recoveryFenceV1Equals(blocked.fullFence, fence)
        || blocked.quarantinedResultSha256 !== fingerprint) {
        const error = new Error('project integrity gate clear did not match the persisted blocker');
        error.code = 'PROJECT_INTEGRITY_GATE_CLEAR_MISMATCH';
        throw error;
      }
      return blocked;
    });
    if (existing === null) {
      return exclusively(async () => {
        await assertNoUpgradePendingWhileLocked(id);
        const store = await readStore();
        if (Object.hasOwn(store.projects, id)) {
          const error = new Error('project integrity gate was blocked before activation retry');
          error.code = 'PROJECT_INTEGRITY_GATE_ACTIVE';
          throw error;
        }
        const pending = pendingActivations.get(id) ?? null;
        if (pending === null) return false;
        if (!recoveryFenceV1Equals(pending.fullFence, fence)
          || pending.quarantinedResultSha256 !== fingerprint) {
          const error = new Error('pending project gate activation does not match the verified blocker');
          error.code = 'PROJECT_INTEGRITY_GATE_CLEAR_MISMATCH';
          throw error;
        }
        await activateProjectAdmission({ projectId: id, fullFence: fence });
        pendingActivations.delete(id);
        localFailStops.delete(id);
        return true;
      });
    }
    // Reopen first. If this external step fails, the durable gate remains and
    // the exact clear can safely retry after restart. The in-process admission
    // path still consults this gate, so no claim can publish in between.
    await openProjectAdmission({ projectId: id, fullFence: fence });
    return exclusively(async () => {
      await assertNoUpgradePendingWhileLocked(id);
      const store = await readStore();
      const current = store.projects[id] ?? null;
      if (current === null) return false;
      if (!recoveryFenceV1Equals(current.fullFence, fence)
        || current.quarantinedResultSha256 !== fingerprint) {
        const error = new Error('project integrity gate changed while it was reopening');
        error.code = 'PROJECT_INTEGRITY_GATE_CLEAR_MISMATCH';
        throw error;
      }
      const projects = { ...store.projects };
      delete projects[id];
      await writeStore({ version: STORE_VERSION, projects });
      pendingActivations.set(id, {
        fullFence: fence,
        quarantinedResultSha256: fingerprint
      });
      await activateProjectAdmission({ projectId: id, fullFence: fence });
      pendingActivations.delete(id);
      localFailStops.delete(id);
      return true;
    });
  };

  const withProjectIntegrityDecision = ({
    projectId: inputProjectId,
    decideBlock,
    afterBlock = async () => undefined
  } = {}, operation) => {
    const id = projectId(inputProjectId);
    if (typeof operation !== 'function' || typeof decideBlock !== 'function'
      || typeof afterBlock !== 'function') {
      throw new TypeError('project integrity decision dependencies are invalid');
    }
    if (localFailStops.has(id)) {
      const error = new Error('project integrity gate blocks this commit');
      error.code = 'PROJECT_INTEGRITY_GATE_ACTIVE';
      return Promise.reject(error);
    }
    return exclusively(async () => {
      await assertNoUpgradePendingWhileLocked(id);
      const store = await readStore();
      if (localFailStops.has(id) || Object.hasOwn(store.projects, id)) {
        const error = new Error('project integrity gate blocks this commit');
        error.code = 'PROJECT_INTEGRITY_GATE_ACTIVE';
        throw error;
      }
      try {
        return await operation();
      } catch (publicationError) {
        const blocker = await decideBlock(publicationError);
        if (blocker === null) throw publicationError;
        const normalized = normalizeProjectBlock(blocker);
        if (normalized.id !== id) {
          throw new TypeError('project integrity gate decision crossed project scope');
        }
        localFailStops.add(id);
        try {
          await persistProjectBlockWhileLocked(normalized);
        } catch (persistenceError) {
          const error = new Error(
            'project integrity blocker could not be durably persisted',
            { cause: persistenceError }
          );
          error.code = 'PROJECT_INTEGRITY_GATE_PERSISTENCE_FAILED';
          error.reasonCode = normalized.fixedReason;
          error.publicationError = publicationError;
          error.blocker = blocker;
          throw error;
        }
        let admissionError = null;
        try {
          await closeProjectAdmissionWhileLocked(normalized);
        } catch (error) {
          admissionError = error;
        }
        let settlementError = null;
        try {
          await afterBlock({ publicationError, blocker });
        } catch (error) {
          settlementError = error;
        }
        if (publicationError && typeof publicationError === 'object') {
          publicationError.projectIntegrityBlockPersisted = true;
          publicationError.projectIntegrityBlocker = blocker;
        }
        if (settlementError !== null) {
          settlementError.projectIntegrityBlockPersisted = true;
          settlementError.projectIntegrityBlocker = blocker;
          settlementError.publicationError = publicationError;
          throw settlementError;
        }
        if (admissionError !== null) {
          admissionError.projectIntegrityBlocker = blocker;
          admissionError.publicationError = publicationError;
          throw admissionError;
        }
        throw publicationError;
      }
    });
  };

  const withProjectIntegrityClear = (input = {}, operation) => (
    withProjectIntegrityDecision({
      ...input,
      decideBlock: () => null
    }, operation)
  );

  const withProjectIntegrityRecheck = createProjectIntegrityRecheck({
    normalizeProjectBlock,
    normalizeProjectId: projectId,
    exclusively,
    readStore,
    assertNoUpgradePendingWhileLocked,
    localFailStops
  });

  const withProjectIntegrityRecheckDecision = createProjectIntegrityRecheckDecision({
    normalizeProjectBlock,
    normalizeProjectId: projectId,
    exclusively,
    readStore,
    writeStore,
    storeVersion: STORE_VERSION,
    blockedAt: () => nowIso(now),
    closeProjectAdmissionWhileLocked,
    localFailStops,
    readUpgradeStore: upgradeStore.read,
    beginUpgradeWhileLocked: upgradeStore.beginWhileLocked,
    completeUpgradeWhileLocked: upgradeStore.completeWhileLocked
  });

  const reconcilePendingRecheckUpgrade = createPendingRecheckUpgradeReconciler({
    normalizeProjectId: projectId,
    exclusively,
    upgradeStore,
    localFailStops,
    readStore,
    writeStore,
    storeVersion: STORE_VERSION,
    blockedAt: () => nowIso(now),
    closeProjectAdmissionWhileLocked
  });

  return Object.freeze({
    readProjectGate,
    readDurableProjectGate,
    inspectProjectGate,
    blockProject,
    clearAfterVerifiedRecheck,
    withProjectIntegrityDecision,
    withProjectIntegrityRecheckDecision,
    reconcilePendingRecheckUpgrade,
    withProjectIntegrityRecheck,
    withProjectIntegrityClear,
    storeFile: target
  });
};
