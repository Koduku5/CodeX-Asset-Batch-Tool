export const MAX_INLINE_CLASSIFICATION_JSON_BYTES = 1024 * 1024;
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const canonicalJsonValue = (value, path, seen, depth) => {
  if (depth > 64) {
    throw new PromptBranchSdkError(
      'CODEX_CLASSIFICATION_INLINE_INPUT_INVALID',
      `分类内联输入 ${path} 超过 JSON 嵌套限制`
    );
  }
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new PromptBranchSdkError(
        'CODEX_CLASSIFICATION_INLINE_INPUT_INVALID',
        `分类内联输入 ${path} 含非有限数字`
      );
    }
    return value;
  }
  if (typeof value !== 'object') {
    throw new PromptBranchSdkError(
      'CODEX_CLASSIFICATION_INLINE_INPUT_INVALID',
      `分类内联输入 ${path} 只能包含 JSON 值`
    );
  }
  if (seen.has(value)) {
    throw new PromptBranchSdkError(
      'CODEX_CLASSIFICATION_INLINE_INPUT_INVALID',
      `分类内联输入 ${path} 不得包含循环引用`
    );
  }
  seen.add(value);
  let normalized;
  if (Array.isArray(value)) {
    normalized = value.map((entry, index) => canonicalJsonValue(
      entry, `${path}[${index}]`, seen, depth + 1
    ));
  } else {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new PromptBranchSdkError(
        'CODEX_CLASSIFICATION_INLINE_INPUT_INVALID',
        `分类内联输入 ${path} 必须是普通 JSON 对象`
      );
    }
    normalized = {};
    for (const key of Object.keys(value).sort()) {
      normalized[key] = canonicalJsonValue(value[key], `${path}.${key}`, seen, depth + 1);
    }
  }
  seen.delete(value);
  return normalized;
};

export class PromptBranchSdkError extends Error {
  constructor(code, message, {
    cause = null,
    details = {},
    retryableToolViolation = false
  } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'PromptBranchSdkError';
    this.code = code;
    this.details = Object.freeze(isRecord(details) ? { ...details } : {});
    this.retryableToolViolation = retryableToolViolation === true;
  }
}

export const canonicalizeInlineClassificationInput = (value, {
  maximumBytes = MAX_INLINE_CLASSIFICATION_JSON_BYTES
} = {}) => {
  if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 1
    || maximumBytes > MAX_INLINE_CLASSIFICATION_JSON_BYTES) {
    throw new TypeError('maximumBytes must be between 1 and 1 MiB');
  }
  const canonical = JSON.stringify(canonicalJsonValue(value, '$', new Set(), 0));
  const byteLength = Buffer.byteLength(canonical, 'utf8');
  if (byteLength > maximumBytes) {
    throw new PromptBranchSdkError(
      'CODEX_CLASSIFICATION_INLINE_INPUT_TOO_LARGE',
      '分类内联 UTF-8 JSON 超过 1 MiB，已在 SDK 调用前阻断',
      { details: { byteLength, maximumBytes } }
    );
  }
  return Object.freeze({ canonical, byteLength });
};
