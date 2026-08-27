import { mkdir, readFile } from 'node:fs/promises';
import { isAbsolute, join, parse, resolve } from 'node:path';

import { writeJsonFileAtomic } from '../storage/atomic-json-file.mjs';

export const MANAGED_THREAD_LOCATOR_INDEX_FILENAME = 'managed-thread-index.v1.json';
export const MANAGED_THREAD_LOCATOR_INDEX_VERSION = 1;
export const MANAGED_THREAD_LIFECYCLE_STATES = Object.freeze([
  'active',
  'externally_archived',
  'restoring',
  'externally_deleted',
  'draining',
  'completed',
  'archived'
]);

const LIFECYCLE_STATE_SET = new Set(MANAGED_THREAD_LIFECYCLE_STATES);
const LANE_SET = new Set(['generation', 'gallery-revision', 'gallery-derivation']);
const MAX_INDEX_BYTES = 8 * 1024 * 1024;
const MAX_ENTRIES = 50_000;
const DOCUMENT_KEYS = Object.freeze(['entries', 'version']);
const ENTRY_KEYS = Object.freeze([
  'archivedDetectedAt',
  'claimId',
  'createdAt',
  'deletedDetectedAt',
  'executionId',
  'itemId',
  'lane',
  'lifecycleState',
  'projectId',
  'projectRootIdentity',
  'restoredAt',
  'threadId',
  'turnId',
  'updatedAt'
]);
const BIND_KEYS = Object.freeze([
  'claimId',
  'executionId',
  'itemId',
  'lane',
  'projectId',
  'projectRootIdentity',
  'threadId',
  'turnId'
]);
const IMMUTABLE_IDENTITY_KEYS = Object.freeze([
  'projectId',
  'projectRootIdentity',
  'lane',
  'executionId',
  'claimId'
]);
const ALLOWED_TRANSITIONS = Object.freeze({
  active: new Set(['externally_archived', 'externally_deleted', 'draining', 'completed']),
  externally_archived: new Set(['restoring', 'externally_deleted', 'draining', 'completed']),
  restoring: new Set(['active', 'externally_archived', 'externally_deleted', 'draining']),
  externally_deleted: new Set(['draining', 'completed']),
  draining: new Set(['externally_deleted', 'completed']),
  completed: new Set(['archived']),
  archived: new Set()
});

export class ManagedThreadLocatorIndexError extends Error {
  constructor(code, message, cause = null) {
    super(message, cause ? { cause } : undefined);
    this.name = 'ManagedThreadLocatorIndexError';
    this.code = code;
  }
}

const isRecord = (value) => value !== null && typeof value === 'object'
  && !Array.isArray(value);

const hasExactKeys = (value, keys) => isRecord(value)
  && Object.keys(value).sort().join('\0') === [...keys].sort().join('\0');

const assertOpaqueId = (value, label) => {
  if (typeof value !== 'string' || value.length < 1 || value.length > 512
    || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new ManagedThreadLocatorIndexError(
      'MANAGED_THREAD_LOCATOR_INPUT_INVALID',
      `${label} 必须是非空的不透明标识`
    );
  }
  return value;
};

const normalizeInvocationId = (value, label) => value === null
  ? null
  : assertOpaqueId(value, label);

const assertLifecycleState = (value) => {
  if (!LIFECYCLE_STATE_SET.has(value)) {
    throw new ManagedThreadLocatorIndexError(
      'MANAGED_THREAD_LIFECYCLE_INVALID',
      '托管线程生命周期状态无效'
    );
  }
  return value;
};

const isoMilliseconds = (value) => {
  if (typeof value !== 'string') return null;
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds) || new Date(milliseconds).toISOString() !== value) return null;
  return milliseconds;
};

const validateStoredTimestamp = (value, label, { nullable = false } = {}) => {
  if (nullable && value === null) return null;
  const milliseconds = isoMilliseconds(value);
  if (milliseconds === null) {
    throw new ManagedThreadLocatorIndexError(
      'MANAGED_THREAD_INDEX_INVALID',
      `托管线程索引中的 ${label} 时间无效`
    );
  }
  return milliseconds;
};

const cloneEntry = (entry) => Object.freeze({ ...entry });

const validateStoredEntry = (value) => {
  if (!hasExactKeys(value, ENTRY_KEYS)) {
    throw new ManagedThreadLocatorIndexError(
      'MANAGED_THREAD_INDEX_INVALID',
      '托管线程索引条目字段不完整或包含未知字段'
    );
  }
  const threadId = assertOpaqueId(value.threadId, 'threadId');
  const projectId = assertOpaqueId(value.projectId, 'projectId');
  const projectRootIdentity = assertOpaqueId(value.projectRootIdentity, 'projectRootIdentity');
  if (!LANE_SET.has(value.lane)) {
    throw new ManagedThreadLocatorIndexError(
      'MANAGED_THREAD_INDEX_INVALID',
      '托管线程索引包含未知 lane'
    );
  }
  const executionId = assertOpaqueId(value.executionId, 'executionId');
  const claimId = assertOpaqueId(value.claimId, 'claimId');
  const turnId = normalizeInvocationId(value.turnId, 'turnId');
  const itemId = normalizeInvocationId(value.itemId, 'itemId');
  if (itemId !== null && turnId === null) {
    throw new ManagedThreadLocatorIndexError(
      'MANAGED_THREAD_INDEX_INVALID',
      'itemId 不能在 turnId 之前绑定'
    );
  }
  const lifecycleState = assertLifecycleState(value.lifecycleState);
  const createdAt = validateStoredTimestamp(value.createdAt, 'createdAt');
  const updatedAt = validateStoredTimestamp(value.updatedAt, 'updatedAt');
  const archivedDetectedAt = validateStoredTimestamp(
    value.archivedDetectedAt,
    'archivedDetectedAt',
    { nullable: true }
  );
  const deletedDetectedAt = validateStoredTimestamp(
    value.deletedDetectedAt,
    'deletedDetectedAt',
    { nullable: true }
  );
  const restoredAt = validateStoredTimestamp(value.restoredAt, 'restoredAt', { nullable: true });
  const eventTimes = [archivedDetectedAt, deletedDetectedAt, restoredAt].filter(
    (candidate) => candidate !== null
  );
  if (updatedAt < createdAt || eventTimes.some(
    (candidate) => candidate < createdAt || candidate > updatedAt
  )) {
    throw new ManagedThreadLocatorIndexError(
      'MANAGED_THREAD_INDEX_INVALID',
      '托管线程索引时间顺序无效'
    );
  }
  return cloneEntry({
    threadId,
    projectId,
    projectRootIdentity,
    lane: value.lane,
    executionId,
    claimId,
    turnId,
    itemId,
    lifecycleState,
    createdAt: value.createdAt,
    archivedDetectedAt: value.archivedDetectedAt,
    deletedDetectedAt: value.deletedDetectedAt,
    restoredAt: value.restoredAt,
    updatedAt: value.updatedAt
  });
};

const validateDocument = (value) => {
  if (!hasExactKeys(value, DOCUMENT_KEYS)
    || value.version !== MANAGED_THREAD_LOCATOR_INDEX_VERSION
    || !Array.isArray(value.entries)
    || value.entries.length > MAX_ENTRIES) {
    throw new ManagedThreadLocatorIndexError(
      'MANAGED_THREAD_INDEX_INVALID',
      '托管线程索引版本或结构无效'
    );
  }
  let entries;
  try {
    entries = value.entries.map(validateStoredEntry);
  } catch (error) {
    if (error instanceof ManagedThreadLocatorIndexError
      && error.code !== 'MANAGED_THREAD_INDEX_INVALID') {
      throw new ManagedThreadLocatorIndexError(
        'MANAGED_THREAD_INDEX_INVALID',
        '托管线程索引包含无效条目',
        error
      );
    }
    throw error;
  }
  const ids = new Set();
  for (const entry of entries) {
    if (ids.has(entry.threadId)) {
      throw new ManagedThreadLocatorIndexError(
        'MANAGED_THREAD_INDEX_INVALID',
        '托管线程索引包含重复 threadId'
      );
    }
    ids.add(entry.threadId);
  }
  return entries;
};

const validateApplicationStateRoot = (candidate) => {
  if (typeof candidate !== 'string' || !isAbsolute(candidate) || resolve(candidate) !== candidate
    || parse(candidate).root === candidate) {
    throw new TypeError('applicationStateRoot must be an absolute canonical non-root path');
  }
  return candidate;
};

const currentTimestamp = (now, previous = null) => {
  const value = now();
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new TypeError('now must return a valid Date');
  }
  const timestamp = value.toISOString();
  if (previous !== null && Date.parse(timestamp) < Date.parse(previous)) {
    throw new ManagedThreadLocatorIndexError(
      'MANAGED_THREAD_INDEX_CLOCK_ROLLBACK',
      '系统时间早于托管线程索引的最近更新时间'
    );
  }
  return timestamp;
};

const normalizeBinding = (value) => {
  if (!hasExactKeys(value, BIND_KEYS)) {
    throw new ManagedThreadLocatorIndexError(
      'MANAGED_THREAD_LOCATOR_INPUT_INVALID',
      '托管线程 locator 绑定字段不完整或包含未知字段'
    );
  }
  if (!LANE_SET.has(value.lane)) {
    throw new ManagedThreadLocatorIndexError(
      'MANAGED_THREAD_LOCATOR_INPUT_INVALID',
      '托管线程 locator lane 无效'
    );
  }
  const turnId = normalizeInvocationId(value.turnId, 'turnId');
  const itemId = normalizeInvocationId(value.itemId, 'itemId');
  if (itemId !== null && turnId === null) {
    throw new ManagedThreadLocatorIndexError(
      'MANAGED_THREAD_LOCATOR_INPUT_INVALID',
      'itemId 不能在 turnId 之前绑定'
    );
  }
  return Object.freeze({
    threadId: assertOpaqueId(value.threadId, 'threadId'),
    projectId: assertOpaqueId(value.projectId, 'projectId'),
    projectRootIdentity: assertOpaqueId(value.projectRootIdentity, 'projectRootIdentity'),
    lane: value.lane,
    executionId: assertOpaqueId(value.executionId, 'executionId'),
    claimId: assertOpaqueId(value.claimId, 'claimId'),
    turnId,
    itemId
  });
};

const sortedDocument = (entries) => Object.freeze({
  version: MANAGED_THREAD_LOCATOR_INDEX_VERSION,
  entries: [...entries].sort((left, right) => left.threadId.localeCompare(right.threadId))
});

/**
 * Persistent locator for detecting human intervention in Codex-managed threads.
 * This index is deliberately non-authoritative: callers must never use it to
 * complete a claim, accept an image, or replace an invocation receipt.
 */
export const createManagedThreadLocatorIndex = ({
  applicationStateRoot,
  now = () => new Date(),
  readFileImpl = readFile,
  mkdirImpl = mkdir,
  writeJsonFileAtomicImpl = writeJsonFileAtomic
} = {}) => {
  const root = validateApplicationStateRoot(applicationStateRoot);
  if (typeof now !== 'function' || typeof readFileImpl !== 'function'
    || typeof mkdirImpl !== 'function' || typeof writeJsonFileAtomicImpl !== 'function') {
    throw new TypeError('managed thread locator index dependencies are invalid');
  }
  const target = join(root, MANAGED_THREAD_LOCATOR_INDEX_FILENAME);
  let operation = Promise.resolve();

  const loadEntries = async () => {
    let text;
    try {
      text = await readFileImpl(target, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return [];
      throw new ManagedThreadLocatorIndexError(
        'MANAGED_THREAD_INDEX_READ_FAILED',
        '无法读取托管线程定位索引',
        error
      );
    }
    if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > MAX_INDEX_BYTES) {
      throw new ManagedThreadLocatorIndexError(
        'MANAGED_THREAD_INDEX_INVALID',
        '托管线程定位索引大小无效'
      );
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new ManagedThreadLocatorIndexError(
        'MANAGED_THREAD_INDEX_INVALID',
        '托管线程定位索引不是有效 JSON',
        error
      );
    }
    return validateDocument(parsed);
  };

  const serialize = (work) => {
    const result = operation.then(work, work);
    operation = result.then(() => undefined, () => undefined);
    return result;
  };

  const persist = async (entries) => {
    try {
      await mkdirImpl(root, { recursive: true });
      await writeJsonFileAtomicImpl(target, sortedDocument(entries));
    } catch (error) {
      if (error instanceof ManagedThreadLocatorIndexError) throw error;
      throw new ManagedThreadLocatorIndexError(
        'MANAGED_THREAD_INDEX_WRITE_FAILED',
        '无法保存托管线程定位索引',
        error
      );
    }
  };

  const readLocator = (threadId) => serialize(async () => {
    const id = assertOpaqueId(threadId, 'threadId');
    const entry = (await loadEntries()).find((candidate) => candidate.threadId === id);
    return entry ? cloneEntry(entry) : null;
  });

  const listLocators = () => serialize(async () => Object.freeze(
    (await loadEntries()).map(cloneEntry)
  ));

  const bindLocator = (input) => serialize(async () => {
    const binding = normalizeBinding(input);
    const entries = await loadEntries();
    const index = entries.findIndex((entry) => entry.threadId === binding.threadId);
    if (index === -1) {
      const timestamp = currentTimestamp(now);
      const created = cloneEntry({
        ...binding,
        lifecycleState: 'active',
        createdAt: timestamp,
        archivedDetectedAt: null,
        deletedDetectedAt: null,
        restoredAt: null,
        updatedAt: timestamp
      });
      await persist([...entries, created]);
      return created;
    }
    const previous = entries[index];
    if (IMMUTABLE_IDENTITY_KEYS.some((key) => previous[key] !== binding[key])) {
      throw new ManagedThreadLocatorIndexError(
        'MANAGED_THREAD_LOCATOR_IDENTITY_CONFLICT',
        'threadId 已绑定到不同的项目、lane、execution 或 claim 身份'
      );
    }
    if ((previous.turnId !== null && binding.turnId !== null && previous.turnId !== binding.turnId)
      || (previous.itemId !== null && binding.itemId !== null && previous.itemId !== binding.itemId)) {
      throw new ManagedThreadLocatorIndexError(
        'MANAGED_THREAD_LOCATOR_IDENTITY_CONFLICT',
        'threadId 已绑定到不同的 turn 或 item 身份'
      );
    }
    const turnId = previous.turnId ?? binding.turnId;
    const itemId = previous.itemId ?? binding.itemId;
    if (turnId === previous.turnId && itemId === previous.itemId) return cloneEntry(previous);
    const updated = cloneEntry({
      ...previous,
      turnId,
      itemId,
      updatedAt: currentTimestamp(now, previous.updatedAt)
    });
    entries[index] = updated;
    await persist(entries);
    return updated;
  });

  const updateLocatorLifecycle = (threadId, lifecycleState) => serialize(async () => {
    const id = assertOpaqueId(threadId, 'threadId');
    const nextState = assertLifecycleState(lifecycleState);
    const entries = await loadEntries();
    const index = entries.findIndex((entry) => entry.threadId === id);
    if (index === -1) {
      throw new ManagedThreadLocatorIndexError(
        'MANAGED_THREAD_LOCATOR_NOT_FOUND',
        '找不到托管线程 locator'
      );
    }
    const previous = entries[index];
    if (previous.lifecycleState === nextState) return cloneEntry(previous);
    if (!ALLOWED_TRANSITIONS[previous.lifecycleState].has(nextState)) {
      throw new ManagedThreadLocatorIndexError(
        'MANAGED_THREAD_LIFECYCLE_CONFLICT',
        `托管线程生命周期不能从 ${previous.lifecycleState} 变更为 ${nextState}`
      );
    }
    const timestamp = currentTimestamp(now, previous.updatedAt);
    const updated = cloneEntry({
      ...previous,
      lifecycleState: nextState,
      archivedDetectedAt: nextState === 'externally_archived'
        ? timestamp : previous.archivedDetectedAt,
      deletedDetectedAt: nextState === 'externally_deleted'
        ? timestamp : previous.deletedDetectedAt,
      restoredAt: previous.lifecycleState === 'restoring' && nextState === 'active'
        ? timestamp : previous.restoredAt,
      updatedAt: timestamp
    });
    entries[index] = updated;
    await persist(entries);
    return updated;
  });

  return Object.freeze({
    readLocator,
    listLocators,
    bindLocator,
    updateLocatorLifecycle,
    get target() { return target; }
  });
};
