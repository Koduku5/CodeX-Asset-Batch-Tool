const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
const STATUS = new Set(['ready', 'blocked', 'active', 'completed', 'cancelled']);
const BACKENDS = new Set([null, 'builtin', 'api', 'multiple', 'other']);
const DISPATCH_MODES = new Set(['codex-desktop-task', 'clipboard-fallback']);

export class ImagegenHandoffAdapterError extends Error {
  constructor(code, message, cause = null) {
    super(message);
    this.name = 'ImagegenHandoffAdapterError';
    this.code = code;
    this.cause = cause;
  }
}

const fail = (code, message, cause) => { throw new ImagegenHandoffAdapterError(code, message, cause); };
const exactKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join('\0') === [...keys].sort().join('\0');
const projectId = (value) => {
  if (typeof value !== 'string' || !PROJECT_ID.test(value)) fail('INVALID_PROJECT_ID', '项目编号无效');
  return value;
};
const boundedText = (value, label, max = 240) => {
  if (typeof value !== 'string' || !value || value.length > max || /[\u0000-\u001f\u007f]/u.test(value)) fail('INVALID_RESPONSE', `${label}无效`);
  return value;
};
const count = (value) => Number.isSafeInteger(value) && value >= 0 ? value : fail('INVALID_RESPONSE', '队列数量无效');
const pauseDto = (value) => {
  if (!exactKeys(value, ['projectId', 'paused']) || projectId(value.projectId) === '' || value.paused !== true) {
    fail('INVALID_RESPONSE', '内置出图暂停响应无效');
  }
  return Object.freeze({ projectId: projectId(value.projectId), paused: true });
};
const cancelDto = (value) => {
  if (!exactKeys(value, ['projectId', 'cancelled']) || projectId(value.projectId) === '' || value.cancelled !== true) {
    fail('INVALID_RESPONSE', '内置出图取消响应无效');
  }
  return Object.freeze({ projectId: projectId(value.projectId), cancelled: true });
};
const discardQueueDto = (value) => {
  if (!exactKeys(value, ['projectId', 'discarded'])
    || projectId(value.projectId) === '' || value.discarded !== true) {
    fail('INVALID_RESPONSE', '取消当前队列响应无效');
  }
  return Object.freeze({ projectId: projectId(value.projectId), discarded: true });
};

const statusDto = (value) => {
  if (!exactKeys(value, [
    'version', 'projectId', 'status', 'reasonCode', 'message', 'queueEstablished',
    'presetConfigured', 'counts', 'quota', 'activeBackend', 'enabledSheets', 'concurrency'
  ])) fail('INVALID_RESPONSE', '内置出图交接状态字段无效');
  if (value.version !== 2 || !STATUS.has(value.status) || typeof value.queueEstablished !== 'boolean' || typeof value.presetConfigured !== 'boolean' || !BACKENDS.has(value.activeBackend)) {
    fail('INVALID_RESPONSE', '内置出图交接状态无效');
  }
  if (!exactKeys(value.counts, ['total', 'selected', 'unselected', 'pending', 'completed', 'failed', 'active'])) fail('INVALID_RESPONSE', '内置出图数量字段无效');
  if (!exactKeys(value.quota, ['limit', 'claimed', 'remaining'])) fail('INVALID_RESPONSE', '内置出图额度字段无效');
  if (!Array.isArray(value.enabledSheets) || value.enabledSheets.some((sheet) => typeof sheet !== 'string')) fail('INVALID_RESPONSE', '当前类别范围无效');
  if (!exactKeys(value.concurrency, ['configured', 'effective'])
    || !Number.isInteger(value.concurrency.configured) || value.concurrency.configured < 1 || value.concurrency.configured > 4
    || !Number.isInteger(value.concurrency.effective) || value.concurrency.effective < 1 || value.concurrency.effective > value.concurrency.configured) {
    fail('INVALID_RESPONSE', '内置出图并发配置无效');
  }
  const normalizedCounts = Object.fromEntries(Object.entries(value.counts).map(([key, item]) => [key, count(item)]));
  const nullableCount = (item) => item === null ? null : count(item);
  return Object.freeze({
    version: 2,
    projectId: projectId(value.projectId),
    status: value.status,
    reasonCode: boundedText(value.reasonCode, 'reasonCode', 80),
    message: boundedText(value.message, 'message'),
    queueEstablished: value.queueEstablished,
    presetConfigured: value.presetConfigured,
    counts: Object.freeze(normalizedCounts),
    quota: Object.freeze({
      limit: nullableCount(value.quota.limit),
      claimed: count(value.quota.claimed),
      remaining: nullableCount(value.quota.remaining)
    }),
    activeBackend: value.activeBackend,
    enabledSheets: Object.freeze([...value.enabledSheets]),
    concurrency: Object.freeze({ ...value.concurrency })
  });
};

const envelope = (payload, validator, label) => {
  if (!exactKeys(payload, ['ok', 'data']) || payload.ok !== true) fail('INVALID_RESPONSE', `${label}响应无效`);
  return validator(payload.data);
};

export class ImagegenHandoffAdapter {
  constructor({
    bridge = globalThis.kaDesktopBridge ?? null,
    fetchImpl = globalThis.fetch?.bind(globalThis),
    baseUrl = ''
  } = {}) {
    this.bridge = bridge;
    this.fetchImpl = fetchImpl;
    this.baseUrl = String(baseUrl || '').replace(/\/+$/u, '');
  }

  async getStatus({ projectId: requestedProjectId }) {
    const id = projectId(requestedProjectId);
    if (typeof this.fetchImpl !== 'function') fail('HANDOFF_UNAVAILABLE', '内置出图状态接口不可用');
    let response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/api/projects/${encodeURIComponent(id)}/imagegen-handoff`, {
        method: 'GET', headers: { accept: 'application/json' }
      });
    } catch (error) {
      fail('HANDOFF_NETWORK_ERROR', '读取内置出图状态失败', error);
    }
    let payload;
    try { payload = await response.json(); } catch (error) { fail('INVALID_RESPONSE', '内置出图状态不是有效 JSON', error); }
    if (!response.ok || payload?.ok === false) fail(payload?.error?.code || 'HANDOFF_STATUS_FAILED', payload?.error?.message || '读取内置出图状态失败');
    const result = envelope(payload, statusDto, '内置出图状态');
    if (result.projectId !== id) fail('PROJECT_MISMATCH', '内置出图状态不属于当前项目');
    return result;
  }

  async prepare({ projectId: requestedProjectId }) {
    const id = projectId(requestedProjectId);
    if (typeof this.bridge?.prepareBuiltinImagegen !== 'function') {
      fail('DESKTOP_REQUIRED', '请使用桌面版将队列交给 Codex 内置 ImageGen');
    }
    const payload = await this.bridge.prepareBuiltinImagegen({ projectId: id });
    if (payload?.ok === false) fail(payload.error?.code || 'HANDOFF_PREPARE_FAILED', payload.error?.message || '内置出图交接失败');
    const data = payload?.ok === true ? payload.data : payload;
    if (!exactKeys(data, ['projectId', 'copied', 'codexOpened', 'sessionDispatched', 'dispatchMode'])
      || projectId(data.projectId) !== id
      || data.copied !== true
      || typeof data.codexOpened !== 'boolean'
      || typeof data.sessionDispatched !== 'boolean'
      || !DISPATCH_MODES.has(data.dispatchMode)
      || (data.sessionDispatched && (!data.codexOpened || data.dispatchMode !== 'codex-desktop-task'))
      || (!data.sessionDispatched && data.dispatchMode !== 'clipboard-fallback')) {
      fail('INVALID_RESPONSE', '内置出图交接回执无效');
    }
    return Object.freeze({
      projectId: id,
      copied: true,
      codexOpened: data.codexOpened,
      sessionDispatched: data.sessionDispatched,
      dispatchMode: data.dispatchMode
    });
  }

  async pause({ projectId: requestedProjectId }) {
    const id = projectId(requestedProjectId);
    if (typeof this.fetchImpl !== 'function') fail('HANDOFF_UNAVAILABLE', '内置出图暂停接口不可用');
    let response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/api/projects/${encodeURIComponent(id)}/imagegen-handoff/pause`, {
        method: 'POST', headers: { accept: 'application/json' }
      });
    } catch (error) {
      fail('HANDOFF_NETWORK_ERROR', '暂停内置出图失败', error);
    }
    let payload;
    try { payload = await response.json(); } catch (error) { fail('INVALID_RESPONSE', '内置出图暂停响应不是有效 JSON', error); }
    if (!response.ok || payload?.ok === false) fail(payload?.error?.code || 'HANDOFF_PAUSE_FAILED', payload?.error?.message || '暂停内置出图失败');
    const result = envelope(payload, pauseDto, '内置出图暂停');
    if (result.projectId !== id) fail('PROJECT_MISMATCH', '内置出图暂停结果不属于当前项目');
    return result;
  }

  async cancel({ projectId: requestedProjectId }) {
    const id = projectId(requestedProjectId);
    if (typeof this.fetchImpl !== 'function') fail('HANDOFF_UNAVAILABLE', '内置出图取消接口不可用');
    let response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/api/projects/${encodeURIComponent(id)}/imagegen-handoff/cancel`, {
        method: 'POST', headers: { accept: 'application/json' }
      });
    } catch (error) {
      fail('HANDOFF_NETWORK_ERROR', '取消内置出图派发失败', error);
    }
    let payload;
    try { payload = await response.json(); } catch (error) { fail('INVALID_RESPONSE', '内置出图取消响应不是有效 JSON', error); }
    if (!response.ok || payload?.ok === false) fail(payload?.error?.code || 'HANDOFF_CANCEL_FAILED', payload?.error?.message || '取消内置出图派发失败');
    const result = envelope(payload, cancelDto, '内置出图取消');
    if (result.projectId !== id) fail('PROJECT_MISMATCH', '内置出图取消结果不属于当前项目');
    return result;
  }

  async discardQueue({ projectId: requestedProjectId }) {
    const id = projectId(requestedProjectId);
    if (typeof this.fetchImpl !== 'function') fail('HANDOFF_UNAVAILABLE', '取消当前队列接口不可用');
    let response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/api/projects/${encodeURIComponent(id)}/imagegen-handoff/queue`, {
        method: 'DELETE', headers: { accept: 'application/json' }
      });
    } catch (error) {
      fail('HANDOFF_NETWORK_ERROR', '取消当前队列失败', error);
    }
    let payload;
    try { payload = await response.json(); } catch (error) { fail('INVALID_RESPONSE', '取消当前队列响应不是有效 JSON', error); }
    if (!response.ok || payload?.ok === false) fail(payload?.error?.code || 'QUEUE_DISCARD_FAILED', payload?.error?.message || '取消当前队列失败');
    const result = envelope(payload, discardQueueDto, '取消当前队列');
    if (result.projectId !== id) fail('PROJECT_MISMATCH', '取消队列结果不属于当前项目');
    return result;
  }
}
