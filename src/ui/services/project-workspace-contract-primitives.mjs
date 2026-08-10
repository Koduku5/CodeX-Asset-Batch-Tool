export class ProjectWorkspaceError extends Error {
  constructor(code, message, cause = null) {
    super(message);
    this.name = 'ProjectWorkspaceError';
    this.code = code;
    this.cause = cause;
  }
}

export const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
export const ownKeys = (value) => Object.keys(value);

export const fail = (code, message, cause = null) => {
  throw new ProjectWorkspaceError(code, message, cause);
};

export const exactKeys = (value, required, optional = [], label = 'DTO') => {
  if (!isRecord(value)) fail('INVALID_RESPONSE', `${label} 必须是对象`);
  const allowed = new Set([...required, ...optional]);
  const unknown = ownKeys(value).filter((key) => !allowed.has(key));
  const missing = required.filter((key) => !Object.hasOwn(value, key));
  if (unknown.length || missing.length) {
    fail(
      'INVALID_RESPONSE',
      `${label} 字段无效${missing.length ? `，缺少：${missing.join(', ')}` : ''}${unknown.length ? `，多出：${unknown.join(', ')}` : ''}`
    );
  }
};

export const shortText = (value, label, { max = 160, nullable = false, empty = false } = {}) => {
  if (nullable && value === null) return null;
  if (typeof value !== 'string' || (!empty && !value.length) || value.length > max) {
    fail('INVALID_RESPONSE', `${label} 必须是${nullable ? ' null 或' : ''}长度不超过 ${max} 的字符串`);
  }
  if (value !== value.trim() || /[\u0000-\u001f\u007f]/u.test(value)) {
    fail('INVALID_RESPONSE', `${label} 含有无效空白或控制字符`);
  }
  return value;
};

export const nullableText = (value, label, max = 160) => shortText(value, label, { max, nullable: true });

export const nonNegativeInteger = (value, label, { nullable = false } = {}) => {
  if (nullable && value === null) return null;
  if (!Number.isSafeInteger(value) || value < 0) fail('INVALID_RESPONSE', `${label} 必须是非负安全整数${nullable ? '或 null' : ''}`);
  return value;
};

export const positiveInteger = (value, label) => {
  if (!Number.isSafeInteger(value) || value <= 0) fail('INVALID_RESPONSE', `${label} 必须是正安全整数`);
  return value;
};

export const nullableTimestamp = (value, label) => {
  if (value === null) return null;
  shortText(value, label, { max: 64 });
  if (!Number.isFinite(Date.parse(value))) fail('INVALID_RESPONSE', `${label} 必须是有效时间戳或 null`);
  return value;
};

export const timestamp = (value, label) => {
  shortText(value, label, { max: 64 });
  if (!Number.isFinite(Date.parse(value))) fail('INVALID_RESPONSE', `${label} 必须是有效时间戳`);
  return value;
};

export const deepFreeze = (value, seen = new WeakSet()) => {
  if ((!isRecord(value) && !Array.isArray(value)) || seen.has(value)) return value;
  seen.add(value);
  for (const child of Object.values(value)) deepFreeze(child, seen);
  return Object.freeze(value);
};
