const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
const RUN_ID = /^builtin-run-[a-f0-9]{32}$/u;
const PHASES = new Set([
  'idle', 'waiting-safe-stop', 'preparing', 'classifying', 'queue-ready',
  'dispatching', 'generating', 'recovering', 'pausing', 'paused',
  'attention-required', 'completed', 'cancelled'
]);
const MODES = new Set([null, 'reuse-or-build', 'reclassify-selected']);
const DESIRED_STATES = new Set([null, 'running', 'paused', 'cancelled']);
const COUNT_KEYS = Object.freeze([
  'total', 'selected', 'unselected', 'pending', 'completed', 'failed', 'active'
]);

export class BuiltinGenerationRunAdapterError extends Error {
  constructor(code, message, cause = null) {
    super(message);
    this.name = 'BuiltinGenerationRunAdapterError';
    this.code = code;
    this.cause = cause;
  }
}

const fail = (code, message, cause) => { throw new BuiltinGenerationRunAdapterError(code, message, cause); };
const exactKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join('\0') === [...keys].sort().join('\0');
const projectId = (value) => {
  if (typeof value !== 'string' || !PROJECT_ID.test(value)) fail('INVALID_PROJECT_ID', '项目编号无效');
  return value;
};
const timeOrNull = (value) => value === null
  || (typeof value === 'string' && Number.isFinite(Date.parse(value)));
const boundedText = (value, label, { empty = false, max = 500 } = {}) => {
  if (typeof value !== 'string' || (!empty && !value) || value.length > max || value.includes('\0')) {
    fail('INVALID_RESPONSE', `${label}无效`);
  }
  return value;
};
const count = (value) => Number.isSafeInteger(value) && value >= 0
  ? value
  : fail('INVALID_RESPONSE', '任务数量无效');

export const builtinGenerationRunDto = (value) => {
  if (!exactKeys(value, [
    'version', 'projectId', 'runId', 'desiredState', 'mode', 'phase', 'reasonCode',
    'message', 'counts', 'retry', 'presetConfirmedAt', 'updatedAt', 'canStart',
    'canPause', 'canContinue', 'canReclassify', 'canCancel'
  ]) || value.version !== 1 || !PHASES.has(value.phase)
    || !MODES.has(value.mode) || !DESIRED_STATES.has(value.desiredState)
    || !(value.runId === null || RUN_ID.test(value.runId))
    || !timeOrNull(value.presetConfirmedAt) || !timeOrNull(value.updatedAt)
    || !exactKeys(value.counts, COUNT_KEYS)
    || !exactKeys(value.retry, ['attempt', 'nextRetryAt', 'lastError'])
    || !Number.isSafeInteger(value.retry.attempt) || value.retry.attempt < 0
    || !timeOrNull(value.retry.nextRetryAt)
    || !['canStart', 'canPause', 'canContinue', 'canReclassify', 'canCancel']
      .every((key) => typeof value[key] === 'boolean')) {
    fail('INVALID_RESPONSE', '内置出图任务状态无效');
  }
  return Object.freeze({
    ...value,
    projectId: projectId(value.projectId),
    reasonCode: boundedText(value.reasonCode, 'reasonCode', { max: 80 }),
    message: boundedText(value.message, '任务消息'),
    counts: Object.freeze(Object.fromEntries(COUNT_KEYS.map((key) => [key, count(value.counts[key])]))),
    retry: Object.freeze({
      attempt: value.retry.attempt,
      nextRetryAt: value.retry.nextRetryAt,
      lastError: boundedText(value.retry.lastError, '恢复错误', { empty: true })
    })
  });
};

const parseResponse = async (response, label) => {
  let payload;
  try { payload = await response.json(); } catch (error) {
    fail('INVALID_RESPONSE', `${label}不是有效 JSON`, error);
  }
  if (!response.ok || payload?.ok !== true) {
    fail(payload?.error?.code || 'REQUEST_FAILED', payload?.error?.message || `${label}失败`);
  }
  if (!exactKeys(payload, ['ok', 'data'])) fail('INVALID_RESPONSE', `${label}响应字段无效`);
  return builtinGenerationRunDto(payload.data);
};

export class BuiltinGenerationRunAdapter {
  constructor({ fetchImpl = globalThis.fetch?.bind(globalThis), baseUrl = '' } = {}) {
    this.fetchImpl = fetchImpl;
    this.baseUrl = String(baseUrl || '').replace(/\/+$/u, '');
  }

  async request(project, suffix, { method = 'GET', body = undefined } = {}) {
    const id = projectId(project);
    if (typeof this.fetchImpl !== 'function') fail('RUN_API_UNAVAILABLE', '内置出图任务接口不可用');
    let response;
    try {
      response = await this.fetchImpl(
        `${this.baseUrl}/api/projects/${encodeURIComponent(id)}/builtin-generation/run${suffix}`,
        {
          method,
          headers: body === undefined
            ? { accept: 'application/json' }
            : { accept: 'application/json', 'content-type': 'application/json' },
          ...(body === undefined ? {} : { body: JSON.stringify(body) })
        }
      );
    } catch (error) {
      fail('RUN_NETWORK_ERROR', '内置出图任务状态暂时不可用', error);
    }
    const result = await parseResponse(response, '内置出图任务');
    if (result.projectId !== id) fail('PROJECT_MISMATCH', '内置出图任务不属于当前项目');
    return result;
  }

  getStatus({ projectId: id }) {
    return this.request(id, '');
  }

  start({ projectId: id, mode, expectedPresetConfirmedAt }) {
    if (!['reuse-or-build', 'reclassify-selected'].includes(mode)
      || typeof expectedPresetConfirmedAt !== 'string'
      || !Number.isFinite(Date.parse(expectedPresetConfirmedAt))) {
      fail('INVALID_RUN_REQUEST', '启动内置出图任务参数无效');
    }
    return this.request(id, '/start', {
      method: 'POST',
      body: { mode, expectedPresetConfirmedAt }
    });
  }

  continueRun({ projectId: id }) {
    return this.request(id, '/continue', { method: 'POST' });
  }

  pause({ projectId: id }) {
    return this.request(id, '/pause', { method: 'POST' });
  }

  cancel({ projectId: id }) {
    return this.request(id, '', { method: 'DELETE' });
  }
}
