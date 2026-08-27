const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const STATUS_STATES = new Set([
  'unavailable', 'starting', 'login_required', 'ready', 'restarting',
  'runtime_switch_pending', 'blocked'
]);
const AUTHORIZATION_STATES = new Set([
  'unknown', 'login_required', 'connected', 'not_required'
]);
const LOWER_HEX_32 = /^[a-f0-9]{32}$/u;
const LOWER_HEX_64 = /^[a-f0-9]{64}$/u;
const BLOCKING_CODE = /^[A-Z][A-Z0-9_]{1,95}$/u;
const LOOPBACK_LOGIN_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

const hasExactKeys = (value, expected) => {
  const keys = Object.keys(value).sort();
  return keys.length === expected.length
    && keys.every((key, index) => key === expected[index]);
};

const isAllowedLoginUrl = (value) => {
  if (typeof value !== 'string' || value.length < 1 || value.length > 4096
    || value !== value.trim() || /[\u0000\r\n]/u.test(value)) return false;
  try {
    const parsed = new URL(value);
    if (parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase().replace(/\.$/u, '');
    if (parsed.protocol === 'http:') {
      return LOOPBACK_LOGIN_HOSTS.has(host) || /^127(?:\.\d{1,3}){3}$/u.test(host);
    }
    return parsed.protocol === 'https:' && (
      host === 'openai.com'
      || host.endsWith('.openai.com')
      || host === 'chatgpt.com'
      || host.endsWith('.chatgpt.com')
    );
  } catch {
    return false;
  }
};

export class CodexStatusError extends Error {
  constructor(code, message, cause = null) {
    super(message);
    this.name = 'CodexStatusError';
    this.code = code;
    this.cause = cause;
  }
}

const validateStatus = (value) => {
  if (!isRecord(value)) throw new CodexStatusError('INVALID_RESPONSE', 'Codex 状态响应无效');
  const expected = [
    'authorization', 'blockingCode', 'capabilities', 'checkedAt', 'cli',
    'codexHome', 'message', 'runtimeGeneration', 'state', 'version'
  ];
  if (!hasExactKeys(value, expected)) {
    throw new CodexStatusError('INVALID_RESPONSE', 'Codex 状态字段无效');
  }
  const cliValid = value.cli === null || (
    isRecord(value.cli)
    && hasExactKeys(value.cli, ['path', 'sha256', 'version'])
    && typeof value.cli.path === 'string'
    && value.cli.path.length >= 1
    && value.cli.path.length <= 32_767
    && !value.cli.path.includes('\0')
    && typeof value.cli.version === 'string'
    && value.cli.version.length >= 1
    && value.cli.version.length <= 96
    && LOWER_HEX_64.test(value.cli.sha256)
  );
  const capabilitiesValid = isRecord(value.capabilities)
    && hasExactKeys(value.capabilities, [
      'account', 'imageGeneration', 'model', 'threadLifecycle'
    ])
    && Object.values(value.capabilities).every((capability) => typeof capability === 'boolean');
  const runtimeGenerationValid = value.runtimeGeneration === null
    || (typeof value.runtimeGeneration === 'string' && LOWER_HEX_32.test(value.runtimeGeneration));
  const codexHomeValid = value.codexHome === null || (
    typeof value.codexHome === 'string'
    && value.codexHome.length >= 1
    && value.codexHome.length <= 32_767
    && !value.codexHome.includes('\0')
  );
  const blockingCodeValid = value.blockingCode === null || (
    typeof value.blockingCode === 'string' && BLOCKING_CODE.test(value.blockingCode)
  );
  if (
    value.version !== 2
    || !STATUS_STATES.has(value.state)
    || !AUTHORIZATION_STATES.has(value.authorization)
    || typeof value.message !== 'string'
    || value.message.length < 1
    || value.message.length > 240
    || !Number.isFinite(Date.parse(value.checkedAt))
    || !cliValid
    || !capabilitiesValid
    || !runtimeGenerationValid
    || !codexHomeValid
    || !blockingCodeValid
    || (value.state === 'ready' && (
      !['connected', 'not_required'].includes(value.authorization)
      || value.runtimeGeneration === null
      || value.cli === null
      || value.codexHome === null
      || Object.values(value.capabilities).some((capability) => capability !== true)
      || value.blockingCode !== null
    ))
    || (value.state === 'login_required' && value.authorization !== 'login_required')
  ) {
    throw new CodexStatusError('INVALID_RESPONSE', 'Codex 状态内容无效');
  }
  return Object.freeze({
    ...value,
    capabilities: Object.freeze({ ...value.capabilities }),
    cli: value.cli === null ? null : Object.freeze({ ...value.cli }),
    connected: value.state === 'ready'
  });
};

const validateLoginReceipt = (value) => {
  if (!isRecord(value)) throw new CodexStatusError('INVALID_RESPONSE', 'Codex 登录响应无效');
  const expected = ['alreadyConnected', 'authUrl', 'loginId', 'loginInProgress', 'started'];
  const nullableBoundedString = (candidate, maximum) => candidate === null || (
    typeof candidate === 'string' && candidate.length >= 1 && candidate.length <= maximum
  );
  const authUrlValid = value.authUrl === null || isAllowedLoginUrl(value.authUrl);
  if (
    !hasExactKeys(value, expected)
    || typeof value.started !== 'boolean'
    || typeof value.alreadyConnected !== 'boolean'
    || typeof value.loginInProgress !== 'boolean'
    || (value.alreadyConnected && (value.started || value.loginInProgress))
    || (value.started && !value.loginInProgress)
    || !nullableBoundedString(value.loginId, 256)
    || !authUrlValid
    || (value.loginInProgress && (value.loginId === null || value.authUrl === null))
    || (!value.loginInProgress && (value.loginId !== null || value.authUrl !== null))
    || (!value.alreadyConnected && !value.loginInProgress)
  ) {
    throw new CodexStatusError('INVALID_RESPONSE', 'Codex 登录响应字段无效');
  }
  return Object.freeze({ ...value });
};

export class CodexStatusAdapter {
  constructor({ fetchImpl = globalThis.fetch?.bind(globalThis), baseUrl = '' } = {}) {
    this.fetchImpl = fetchImpl;
    this.baseUrl = String(baseUrl || '').replace(/\/+$/u, '');
  }

  async getStatus() {
    return this.request('/api/codex-agent/status', { method: 'GET' }, validateStatus, 'Codex 状态检测');
  }

  async startLogin() {
    return this.request(
      '/api/codex-agent/authorize',
      { method: 'POST' },
      validateLoginReceipt,
      'Codex 登录'
    );
  }

  async request(pathname, init, validate, label) {
    if (typeof this.fetchImpl !== 'function') {
      throw new CodexStatusError('CAPABILITY_UNAVAILABLE', `${label}不可用`);
    }
    let response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${pathname}`, {
        ...init,
        headers: { accept: 'application/json' }
      });
    } catch (error) {
      throw new CodexStatusError('NETWORK_ERROR', `${label}请求失败`, error);
    }
    let payload;
    try {
      payload = await response.json();
    } catch (error) {
      throw new CodexStatusError('INVALID_RESPONSE', 'Codex 状态检测未返回有效 JSON', error);
    }
    if (!response.ok || payload?.ok !== true) {
      throw new CodexStatusError(
        payload?.error?.code || 'HTTP_ERROR',
        payload?.error?.message || `${label}失败`
      );
    }
    return validate(payload.data);
  }
}
