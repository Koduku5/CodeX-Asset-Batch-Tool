const safeDetails = (value) => (
  value && typeof value === 'object' && !Array.isArray(value) ? { ...value } : {}
);

export class CodexAppServerTransportError extends Error {
  constructor(code, message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'CodexAppServerTransportError';
    this.code = String(code || 'APP_SERVER_TRANSPORT_ERROR');
    this.method = typeof options.method === 'string' ? options.method : null;
    this.requestId = Number.isSafeInteger(options.requestId) || typeof options.requestId === 'string'
      ? options.requestId
      : null;
    this.runtimeGeneration = typeof options.runtimeGeneration === 'string'
      ? options.runtimeGeneration
      : null;
    this.connectionEpoch = Number.isSafeInteger(options.connectionEpoch)
      || typeof options.connectionEpoch === 'string'
      ? options.connectionEpoch
      : null;
    this.outcomeUnknown = options.outcomeUnknown === true;
    this.details = Object.freeze(safeDetails(options.details));
  }
}

export class CodexAppServerRpcError extends CodexAppServerTransportError {
  constructor(message, options = {}) {
    super('APP_SERVER_RPC_ERROR', message, {
      ...options,
      outcomeUnknown: false,
      details: {
        ...safeDetails(options.details),
        rpcError: options.rpcError
      }
    });
    this.name = 'CodexAppServerRpcError';
    this.rpcError = options.rpcError;
  }
}

export const createTransportError = (code, message, context = {}, overrides = {}) => (
  new CodexAppServerTransportError(code, message, {
    runtimeGeneration: context.runtimeGeneration,
    connectionEpoch: context.connectionEpoch,
    ...overrides
  })
);

export const requestScopedTransportError = (error, request, context = {}) => (
  new CodexAppServerTransportError(error?.code, error?.message || 'Codex App Server 连接失败', {
    cause: error,
    method: request?.method,
    requestId: request?.requestId,
    runtimeGeneration: context.runtimeGeneration,
    connectionEpoch: context.connectionEpoch,
    outcomeUnknown: error?.outcomeUnknown === true,
    details: error?.details
  })
);
