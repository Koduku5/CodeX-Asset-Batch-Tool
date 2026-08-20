const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/u;
const REASONING_EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh']);

export class CodexRuntimeConfigAdapterError extends Error {
  constructor(code, message, cause = null) {
    super(message);
    this.name = 'CodexRuntimeConfigAdapterError';
    this.code = code;
    this.cause = cause;
  }
}

const fail = (code, message, cause = null) => {
  throw new CodexRuntimeConfigAdapterError(code, message, cause);
};
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const exactKeys = (value, required, label) => {
  if (!isObject(value)) fail('INVALID_RESPONSE', `${label}必须是对象`);
  const actual = Object.keys(value).sort();
  const expected = [...required].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    fail('INVALID_RESPONSE', `${label}字段无效`);
  }
};
const textValue = (value, label, maximum, { nullable = false } = {}) => {
  if (nullable && value === null) return null;
  if (typeof value !== 'string' || !value.length || value.length > maximum
    || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)) {
    fail('INVALID_RESPONSE', `${label}无效`);
  }
  return value;
};

export const runtimeConfigDto = (value) => {
  const legacyKeys = ['model', 'reasoningEffort', 'modelLabel', 'reasoningEffortLabel', 'source'];
  const currentKeys = [...legacyKeys, 'analysisConcurrency'];
  try {
    exactKeys(value, currentKeys, 'Codex 配置');
  } catch {
    exactKeys(value, legacyKeys, 'Codex 配置');
    value = { ...value, analysisConcurrency: 3 };
  }
  const model = textValue(value.model, '模型', 128, { nullable: true });
  const reasoningEffort = textValue(value.reasoningEffort, '思考等级', 32, { nullable: true });
  const modelLabel = textValue(value.modelLabel, '模型显示名', 128);
  const reasoningEffortLabel = textValue(value.reasoningEffortLabel, '思考等级显示名', 32);
  if (!Number.isInteger(value.analysisConcurrency)
    || value.analysisConcurrency < 1 || value.analysisConcurrency > 12) {
    fail('INVALID_RESPONSE', '并发会话数无效');
  }
  if (!['local-codex-config', 'software-settings'].includes(value.source)) {
    fail('INVALID_RESPONSE', 'Codex 配置来源无效');
  }
  return Object.freeze({
    model,
    reasoningEffort,
    analysisConcurrency: value.analysisConcurrency,
    modelLabel,
    reasoningEffortLabel,
    source: value.source
  });
};

const envelope = (value, validator, label) => {
  exactKeys(value, ['ok', 'data'], `${label}响应`);
  if (value.ok !== true) fail('INVALID_RESPONSE', `${label}响应无效`);
  return validator(value.data);
};

export class CodexRuntimeConfigAdapter {
  constructor({ fetchImpl = globalThis.fetch?.bind(globalThis), baseUrl = '' } = {}) {
    this.fetchImpl = fetchImpl;
    this.baseUrl = String(baseUrl || '').replace(/\/+$/u, '');
  }

  async get() {
    return this.request(
      '/api/codex-agent/runtime-config',
      { method: 'GET' },
      runtimeConfigDto,
      '读取 Codex 配置'
    );
  }

  async update({ model, reasoningEffort, analysisConcurrency } = {}) {
    if (typeof model !== 'string' || !MODEL_NAME.test(model)
      || !REASONING_EFFORTS.has(reasoningEffort)
      || !Number.isInteger(analysisConcurrency)
      || analysisConcurrency < 1 || analysisConcurrency > 12) {
      fail('INVALID_CODEX_RUNTIME_CONFIG', '请选择有效的模型、思考等级和并发会话数');
    }
    return this.request(
      '/api/codex-agent/runtime-config',
      { method: 'PUT', body: JSON.stringify({ model, reasoningEffort, analysisConcurrency }) },
      runtimeConfigDto,
      '保存 Codex 配置'
    );
  }

  async request(pathname, init, validator, label) {
    if (typeof this.fetchImpl !== 'function') {
      fail('CAPABILITY_UNAVAILABLE', 'Codex 配置接口不可用');
    }
    const headers = { accept: 'application/json', ...(init.headers || {}) };
    if (typeof init.body === 'string') headers['content-type'] = 'application/json';
    let response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${pathname}`, { ...init, headers });
    } catch (error) {
      fail('NETWORK_ERROR', `${label}失败`, error);
    }
    let payload;
    try {
      payload = await response.json();
    } catch (error) {
      fail('INVALID_RESPONSE', `${label}没有返回有效 JSON`, error);
    }
    if (!response.ok) {
      fail(payload?.error?.code || 'HTTP_ERROR', payload?.error?.message || `${label}失败`);
    }
    return envelope(payload, validator, label);
  }
}
