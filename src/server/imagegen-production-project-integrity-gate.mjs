import { mkdir, readFile } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';

import {
  normalizeRecoveryFenceV1,
  recoveryFenceV1Equals
} from './imagegen-recovery/contracts.mjs';
import { writeJsonFileAtomic } from './storage/atomic-json-file.mjs';

const STORE_VERSION = 1;
const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,255}$/u;
const SHA256 = /^[a-f0-9]{64}$/u;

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

const quarantineFingerprint = (value) => {
  const normalized = JSON.stringify(value);
  return import('node:crypto').then(({ createHash }) => (
    createHash('sha256').update(normalized).digest('hex')
  ));
};

export const createImagegenProductionProjectIntegrityGate = ({
  storeFile,
  closeProjectAdmission = async () => undefined,
  openProjectAdmission = async () => undefined,
  activateProjectAdmission = async () => undefined,
  now = () => new Date()
} = {}) => {
  const target = canonicalFile(storeFile);
  if (typeof closeProjectAdmission !== 'function' || typeof openProjectAdmission !== 'function'
    || typeof activateProjectAdmission !== 'function' || typeof now !== 'function') {
    throw new TypeError('project integrity gate dependencies are invalid');
  }
  let serial = Promise.resolve();
  const pendingActivations = new Map();
  const exclusively = (operation) => {
    const current = serial.catch(() => {}).then(operation);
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
    await writeJsonFileAtomic(target, store);
  };

  const readProjectGate = async ({ projectId: inputProjectId } = {}) => {
    const id = projectId(inputProjectId);
    const store = await exclusively(readStore);
    return Object.hasOwn(store.projects, id);
  };

  const inspectProjectGate = async ({ projectId: inputProjectId } = {}) => {
    const id = projectId(inputProjectId);
    const store = await exclusively(readStore);
    return store.projects[id] ?? null;
  };

  const blockProject = async ({ fullFence: rawFence, reasonCode, quarantinedResult } = {}) => {
    const fence = normalizeRecoveryFenceV1(rawFence);
    const id = projectId(fence.projectId);
    const fixedReason = safeText(reasonCode, 'project integrity gate reasonCode', 256);
    const fingerprint = await quarantineFingerprint(quarantinedResult);
    const changed = await exclusively(async () => {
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
    });
    // Persistence is the commit point. If scheduler admission closure fails,
    // later reads still fail closed and retry closure without losing evidence.
    await closeProjectAdmission({ projectId: id, fullFence: fence });
    return changed;
  };

  const clearAfterVerifiedRecheck = async ({
    projectId: inputProjectId,
    fullFence: rawFence,
    quarantinedResult
  } = {}) => {
    const id = projectId(inputProjectId);
    const fence = normalizeRecoveryFenceV1(rawFence);
    if (fence.projectId !== id) throw new TypeError('project gate clear crossed project scope');
    const fingerprint = await quarantineFingerprint(quarantinedResult);
    const existing = await exclusively(async () => {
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
      return true;
    }
    // Reopen first. If this external step fails, the durable gate remains and
    // the exact clear can safely retry after restart. The in-process admission
    // path still consults this gate, so no claim can publish in between.
    await openProjectAdmission({ projectId: id, fullFence: fence });
    const cleared = await exclusively(async () => {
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
      return true;
    });
    if (cleared) {
      pendingActivations.set(id, {
        fullFence: fence,
        quarantinedResultSha256: fingerprint
      });
      await activateProjectAdmission({ projectId: id, fullFence: fence });
      pendingActivations.delete(id);
    }
    return cleared;
  };

  return Object.freeze({
    readProjectGate,
    inspectProjectGate,
    blockProject,
    clearAfterVerifiedRecheck,
    storeFile: target
  });
};
