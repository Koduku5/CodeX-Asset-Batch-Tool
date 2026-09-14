import { CodexAppServerTransportError } from './errors.mjs';

const MAX_IDENTIFIER_LENGTH = 512;
const MAX_THREAD_NAME_LENGTH = 120;
const MAX_CURSOR_LENGTH = 8_192;
const MAX_CWD_LENGTH = 32_767;
const MAX_CWD_FILTERS = 32;
const MAX_THREAD_LIST_LIMIT = 100;
const MAX_METADATA_VALUE_LENGTH = 4_096;
const MAX_DEVELOPER_INSTRUCTIONS_LENGTH = 2 * 1024 * 1024;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/u;
const THREAD_SOURCE_KINDS = new Set([
  'cli',
  'vscode',
  'exec',
  'appServer',
  'subAgent',
  'subAgentReview',
  'subAgentCompact',
  'subAgentThreadSpawn',
  'subAgentOther',
  'unknown'
]);

const DEFAULT_CLIENT_INFO = Object.freeze({
  name: 'ka-asset-batch',
  title: 'KA Asset Batch',
  version: '1.3.0'
});

export class CodexAppServerClientError extends Error {
  constructor(code, message, cause = null) {
    super(message, cause ? { cause } : undefined);
    this.name = 'CodexAppServerClientError';
    this.code = code;
  }
}

const isRecord = (value) => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

const requiredId = (value, label) => {
  if (typeof value !== 'string' || value.length === 0
    || value.length > MAX_IDENTIFIER_LENGTH || CONTROL_CHARACTERS.test(value)) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value;
};

const exactKeys = (value, allowed, label) => {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new TypeError(`${label} contains unknown field: ${key}`);
  }
  return value;
};

const boundedString = (value, label, maxLength, { allowEmpty = false } = {}) => {
  if (typeof value !== 'string' || (!allowEmpty && value.length === 0)
    || value.length > maxLength || CONTROL_CHARACTERS.test(value)) {
    throw new TypeError(`${label} must be a control-safe string of at most ${maxLength} characters`);
  }
  return value;
};

const boundedCodePointString = (value, label, maxLength) => {
  if (typeof value !== 'string' || value.length === 0
    || Array.from(value).length > maxLength || CONTROL_CHARACTERS.test(value)) {
    throw new TypeError(`${label} must be a control-safe string of at most ${maxLength} characters`);
  }
  return value;
};

const assertJsonValue = (value, label, seen = new Set(), depth = 0) => {
  if (depth > 64) throw new TypeError(`${label} exceeds the JSON nesting limit`);
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError(`${label} contains a non-finite number`);
    return value;
  }
  if (typeof value !== 'object') throw new TypeError(`${label} must contain only JSON values`);
  if (seen.has(value)) throw new TypeError(`${label} must not contain cycles`);
  seen.add(value);
  if (Array.isArray(value)) {
    value.forEach((entry, index) => assertJsonValue(entry, `${label}[${index}]`, seen, depth + 1));
  } else {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError(`${label} must contain only plain JSON objects`);
    }
    for (const [key, entry] of Object.entries(value)) {
      assertJsonValue(entry, `${label}.${key}`, seen, depth + 1);
    }
  }
  seen.delete(value);
  return value;
};

const cloneRecord = (value, label) => {
  if (!isRecord(value)) throw new TypeError(`${label} must be an object`);
  try {
    return structuredClone(value);
  } catch (error) {
    throw new TypeError(`${label} must be structured-cloneable`, { cause: error });
  }
};

const normalizeClientInfo = (clientInfo) => {
  const supplied = clientInfo === undefined
    ? {}
    : cloneRecord(clientInfo, 'clientInfo');
  const value = { ...DEFAULT_CLIENT_INFO, ...supplied };
  if (!isRecord(value)
    || ['name', 'title', 'version'].some((field) => (
      typeof value[field] !== 'string' || value[field].length === 0 || value[field].length > 100
    ))) {
    throw new TypeError('App Server clientInfo is invalid');
  }
  return Object.freeze({ name: value.name, title: value.title, version: value.version });
};

const normalizeThreadListParams = (params = {}) => {
  const value = exactKeys(cloneRecord(params, 'thread list parameters'), new Set([
    'cursor', 'limit', 'sourceKinds', 'archived', 'cwd', 'useStateDbOnly', 'parentThreadId', 'ancestorThreadId'
  ]), 'thread list parameters');
  const normalized = {};
  if (value.parentThreadId !== undefined && value.ancestorThreadId !== undefined) {
    throw new TypeError('cannot combine parentThreadId and ancestorThreadId');
  }
  for (const field of ['parentThreadId', 'ancestorThreadId']) {
    if (value[field] !== undefined) normalized[field] = requiredId(value[field], field);
  }
  if (value.cursor !== undefined) {
    normalized.cursor = boundedString(value.cursor, 'cursor', MAX_CURSOR_LENGTH);
  }
  if (value.limit !== undefined) {
    if (!Number.isSafeInteger(value.limit) || value.limit < 1
      || value.limit > MAX_THREAD_LIST_LIMIT) {
      throw new TypeError(`limit must be an integer between 1 and ${MAX_THREAD_LIST_LIMIT}`);
    }
    normalized.limit = value.limit;
  }
  if (value.sourceKinds !== undefined) {
    if (!Array.isArray(value.sourceKinds) || value.sourceKinds.length === 0
      || value.sourceKinds.length > THREAD_SOURCE_KINDS.size) {
      throw new TypeError('sourceKinds must be a non-empty bounded array');
    }
    const unique = new Set();
    normalized.sourceKinds = value.sourceKinds.map((sourceKind) => {
      if (typeof sourceKind !== 'string' || !THREAD_SOURCE_KINDS.has(sourceKind)
        || unique.has(sourceKind)) {
        throw new TypeError('sourceKinds contains an unknown or duplicate source kind');
      }
      unique.add(sourceKind);
      return sourceKind;
    });
  }
  if (value.archived !== undefined) {
    if (typeof value.archived !== 'boolean') throw new TypeError('archived must be boolean');
    normalized.archived = value.archived;
  }
  if (value.cwd !== undefined) {
    const cwdValues = Array.isArray(value.cwd) ? value.cwd : [value.cwd];
    if (cwdValues.length === 0 || cwdValues.length > MAX_CWD_FILTERS) {
      throw new TypeError('cwd must contain between 1 and 32 paths');
    }
    const normalizedCwds = cwdValues.map((cwd, index) => (
      boundedString(cwd, `cwd[${index}]`, MAX_CWD_LENGTH)
    ));
    normalized.cwd = Array.isArray(value.cwd) ? normalizedCwds : normalizedCwds[0];
  }
  if (value.useStateDbOnly !== undefined) {
    if (typeof value.useStateDbOnly !== 'boolean') {
      throw new TypeError('useStateDbOnly must be boolean');
    }
    normalized.useStateDbOnly = value.useStateDbOnly;
  }
  return normalized;
};

const normalizeGitInfo = (gitInfo) => {
  if (gitInfo === null) return null;
  const value = exactKeys(cloneRecord(gitInfo, 'gitInfo'), new Set([
    'sha', 'branch', 'originUrl'
  ]), 'gitInfo');
  const normalized = {};
  for (const field of ['sha', 'branch', 'originUrl']) {
    if (value[field] === undefined) continue;
    normalized[field] = value[field] === null
      ? null
      : boundedString(value[field], `gitInfo.${field}`, MAX_METADATA_VALUE_LENGTH);
  }
  if (Object.keys(normalized).length === 0) {
    throw new TypeError('gitInfo must contain an update');
  }
  return normalized;
};

const normalizeThreadMetadata = (metadata) => {
  const value = exactKeys(cloneRecord(metadata, 'thread metadata'), new Set([
    'gitInfo'
  ]), 'thread metadata');
  const normalized = {};
  if (value.gitInfo !== undefined) normalized.gitInfo = normalizeGitInfo(value.gitInfo);
  if (Object.keys(normalized).length === 0) {
    throw new TypeError('thread metadata must contain an update');
  }
  return normalized;
};

const normalizeThreadStartParams = (params = {}) => {
  const value = exactKeys(cloneRecord(params, 'thread start parameters'), new Set([
    'cwd', 'baseInstructions', 'developerInstructions', 'model', 'approvalPolicy', 'sandbox', 'config'
  ]), 'thread start parameters');
  const normalized = {};
  if (value.model !== undefined) normalized.model = boundedString(value.model, 'model', 256);
  if (value.approvalPolicy !== undefined) {
    if (value.approvalPolicy !== 'never') throw new TypeError('managed thread approvalPolicy must be never');
    normalized.approvalPolicy = value.approvalPolicy;
  }
  if (value.sandbox !== undefined) {
    if (!['read-only', 'workspace-write', 'danger-full-access'].includes(value.sandbox)) throw new TypeError('invalid sandbox');
    normalized.sandbox = value.sandbox;
  }
  if (value.config !== undefined) normalized.config = assertJsonValue(cloneRecord(value.config, 'config'), 'config');
  if (value.cwd !== undefined) {
    normalized.cwd = boundedString(value.cwd, 'cwd', MAX_CWD_LENGTH);
  }
  for (const field of ['baseInstructions', 'developerInstructions']) if (value[field] !== undefined) {
    const instructions = value[field];
    if (typeof instructions !== 'string' || !instructions.trim()
      || instructions.length > MAX_DEVELOPER_INSTRUCTIONS_LENGTH
      || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(instructions)) {
      throw new TypeError(`${field} must be bounded, non-empty, and text-safe`);
    }
    normalized[field] = instructions;
  }
  return normalized;
};

const normalizeTurnStartParams = (params) => {
  const value = exactKeys(cloneRecord(params, 'turn parameters'), new Set([
    'threadId', 'input', 'model', 'effort', 'outputSchema'
  ]), 'turn parameters');
  const normalized = {
    threadId: requiredId(value.threadId, 'threadId')
  };
  if (!Array.isArray(value.input)) {
    throw new TypeError('turn input must be an array');
  }
  normalized.input = assertJsonValue(value.input, 'turn input');
  for (const field of ['model', 'effort']) {
    if (value[field] !== undefined) {
      normalized[field] = boundedString(value[field], field, 256);
    }
  }
  if (value.outputSchema !== undefined) {
    normalized.outputSchema = assertJsonValue(value.outputSchema, 'outputSchema');
  }
  return normalized;
};

const normalizeNotificationFilter = (filter) => {
  if (typeof filter === 'string') {
    return { method: boundedString(filter, 'notification method', 256) };
  }
  const value = exactKeys(cloneRecord(filter, 'notification filter'), new Set([
    'method', 'threadId', 'turnId', 'itemId'
  ]), 'notification filter');
  const normalized = {};
  if (Object.hasOwn(value, 'method')) {
    normalized.method = boundedString(value.method, 'notification method', 256);
  }
  for (const field of ['threadId', 'turnId', 'itemId']) {
    if (Object.hasOwn(value, field)) normalized[field] = requiredId(value[field], field);
  }
  return normalized;
};

export const createCodexAppServerClient = ({ connection, clientInfo, experimentalApi = false } = {}) => {
  if (!connection || typeof connection.request !== 'function'
    || typeof connection.notify !== 'function' || typeof connection.close !== 'function') {
    throw new TypeError('Codex App Server client requires a JSONL RPC connection');
  }
  const fixedClientInfo = normalizeClientInfo(clientInfo);
  if (typeof experimentalApi !== 'boolean') throw new TypeError('experimentalApi must be boolean');
  let initializePromise = null;
  let initialized = false;

  const call = async (method, params) => {
    try {
      return await connection.request(method, params);
    } catch (error) {
      if (error instanceof CodexAppServerTransportError) throw error;
      throw new CodexAppServerClientError(
        'APP_SERVER_REQUEST_FAILED',
        `Codex App Server ${method} 请求失败`,
        error
      );
    }
  };

  const initialize = () => {
    if (initialized && initializePromise) return initializePromise;
    if (initializePromise) return initializePromise;
    initializePromise = (async () => {
      const response = await call('initialize', {
        clientInfo: fixedClientInfo,
        capabilities: { experimentalApi }
      });
      try {
        await connection.notify('initialized', {});
      } catch (error) {
        throw new CodexAppServerClientError(
          'APP_SERVER_INITIALIZED_NOTIFICATION_FAILED',
          'Codex App Server initialized 通知失败',
          error
        );
      }
      initialized = true;
      return response;
    })();
    return initializePromise;
  };

  const readAccount = (refreshToken = false) => {
    if (typeof refreshToken !== 'boolean') throw new TypeError('refreshToken must be boolean');
    return call('account/read', { refreshToken });
  };

  const startChatGptLogin = () => call('account/login/start', { type: 'chatgpt' });
  const listModels = () => call('model/list', {});
  const readModelProviderCapabilities = () => call('modelProvider/capabilities/read', {});

  const startThread = (options = {}) => call('thread/start', normalizeThreadStartParams(options));
  const resumeThread = (threadId) => call('thread/resume', { threadId: requiredId(threadId, 'threadId') });
  const readThread = (threadId, options = {}) => {
    const value = exactKeys(cloneRecord(options, 'thread read options'), new Set([
      'includeTurns'
    ]), 'thread read options');
    const includeTurns = value.includeTurns ?? false;
    if (typeof includeTurns !== 'boolean') throw new TypeError('includeTurns must be boolean');
    return call('thread/read', { threadId: requiredId(threadId, 'threadId'), includeTurns });
  };
  const archiveThread = (threadId) => call('thread/archive', {
    threadId: requiredId(threadId, 'threadId')
  });
  const unarchiveThread = (threadId) => call('thread/unarchive', {
    threadId: requiredId(threadId, 'threadId')
  });
  const setThreadName = (threadId, name) => call('thread/name/set', {
    threadId: requiredId(threadId, 'threadId'),
    name: boundedCodePointString(name, 'thread name', MAX_THREAD_NAME_LENGTH)
  });
  const updateThreadMetadata = (threadId, metadata) => call('thread/metadata/update', {
    threadId: requiredId(threadId, 'threadId'),
    ...normalizeThreadMetadata(metadata)
  });
  const listThreads = (params = {}) => call('thread/list', normalizeThreadListParams(params));
  const startTurn = (params) => {
    return call('turn/start', normalizeTurnStartParams(params));
  };
  const interruptTurn = (threadId, turnId) => call('turn/interrupt', {
    threadId: requiredId(threadId, 'threadId'),
    turnId: requiredId(turnId, 'turnId')
  });

  const subscribeNotifications = (filter, listener) => {
    if (typeof listener !== 'function') throw new TypeError('notification listener must be a function');
    if (typeof connection.subscribeNotifications !== 'function') {
      throw new CodexAppServerClientError(
        'CODEX_APP_SERVER_NOTIFICATION_SUBSCRIPTION_UNSUPPORTED',
        '当前 Codex App Server connection 不支持通知订阅'
      );
    }
    return connection.subscribeNotifications(normalizeNotificationFilter(filter), listener);
  };

  const setThreadPinned = async () => {
    throw new CodexAppServerClientError(
      'CODEX_THREAD_PINNING_UNSUPPORTED',
      '当前 Codex App Server 协议不支持线程置顶元数据'
    );
  };

  const bindRuntimeGeneration = (runtimeGeneration) => {
    if (typeof runtimeGeneration !== 'string' || !/^[0-9a-f]{32}$/u.test(runtimeGeneration)) {
      throw new TypeError('runtimeGeneration must be a lowercase 128-bit hex token');
    }
    if (typeof connection.bindRuntimeGeneration === 'function') {
      connection.bindRuntimeGeneration(runtimeGeneration);
    }
  };

  const close = (reason) => connection.close(reason);

  return Object.freeze({
    initialize,
    readAccount,
    startChatGptLogin,
    listModels,
    readModelProviderCapabilities,
    startThread,
    resumeThread,
    readThread,
    archiveThread,
    unarchiveThread,
    setThreadName,
    updateThreadMetadata,
    listThreads,
    startTurn,
    interruptTurn,
    subscribeNotifications,
    setThreadPinned,
    threadPinning: Object.freeze({
      supported: false,
      code: 'CODEX_THREAD_PINNING_UNSUPPORTED'
    }),
    bindRuntimeGeneration,
    close,
    get initialized() { return initialized; },
    get closed() { return connection.closed === true; }
  });
};
