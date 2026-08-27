import { CodexAppServerTransportError } from './errors.mjs';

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

const isRecord = (value) => value !== null && typeof value === 'object'
  && !Array.isArray(value);

const requiredId = (value, label) => {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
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
  const value = { ...DEFAULT_CLIENT_INFO, ...(clientInfo ?? {}) };
  if (!isRecord(value)
    || ['name', 'title', 'version'].some((field) => (
      typeof value[field] !== 'string' || value[field].length === 0 || value[field].length > 100
    ))) {
    throw new TypeError('App Server clientInfo is invalid');
  }
  return Object.freeze({ name: value.name, title: value.title, version: value.version });
};

export const createCodexAppServerClient = ({ connection, clientInfo } = {}) => {
  if (!connection || typeof connection.request !== 'function'
    || typeof connection.notify !== 'function' || typeof connection.close !== 'function') {
    throw new TypeError('Codex App Server client requires a JSONL RPC connection');
  }
  const fixedClientInfo = normalizeClientInfo(clientInfo);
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
        capabilities: { experimentalApi: false }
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

  const startThread = (options = {}) => call('thread/start', cloneRecord(options, 'thread options'));
  const readThread = (threadId, { includeTurns = false } = {}) => {
    if (typeof includeTurns !== 'boolean') throw new TypeError('includeTurns must be boolean');
    return call('thread/read', { threadId: requiredId(threadId, 'threadId'), includeTurns });
  };
  const archiveThread = (threadId) => call('thread/archive', {
    threadId: requiredId(threadId, 'threadId')
  });
  const startTurn = (params) => {
    const value = cloneRecord(params, 'turn parameters');
    requiredId(value.threadId, 'threadId');
    if (!Array.isArray(value.input) || value.input.length === 0) {
      throw new TypeError('turn input must be a non-empty array');
    }
    return call('turn/start', value);
  };
  const interruptTurn = (threadId, turnId) => call('turn/interrupt', {
    threadId: requiredId(threadId, 'threadId'),
    turnId: requiredId(turnId, 'turnId')
  });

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
    readThread,
    archiveThread,
    startTurn,
    interruptTurn,
    bindRuntimeGeneration,
    close,
    get initialized() { return initialized; },
    get closed() { return connection.closed === true; }
  });
};
