export class CodexAppServerStatusError extends Error {
  constructor(code, message, { status = 503, cause = null } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'CodexAppServerStatusError';
    this.code = code;
    this.status = status;
  }
}

const unavailableStatus = (now) => Object.freeze({
  version: 2,
  state: 'unavailable',
  authorization: 'unknown',
  checkedAt: now().toISOString(),
  message: '未找到可用的 Codex Desktop',
  runtimeGeneration: null,
  cli: null,
  codexHome: null,
  capabilities: Object.freeze({
    imageGeneration: false,
    threadLifecycle: false,
    account: false,
    model: false
  }),
  blockingCode: 'CODEX_DESKTOP_NOT_FOUND'
});

export function createUnavailableCodexAppServerStatusService({
  now = () => new Date()
} = {}) {
  if (typeof now !== 'function') throw new TypeError('now must be a function');
  return Object.freeze({
    getStatus: async () => unavailableStatus(now),
    startLogin: async () => {
      throw new CodexAppServerStatusError(
        'CODEX_DESKTOP_NOT_FOUND',
        '未找到可用的 Codex Desktop'
      );
    }
  });
}
