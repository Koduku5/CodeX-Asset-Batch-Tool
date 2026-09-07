import { createHash } from 'node:crypto';
import {
  isAbsolute,
  normalize as normalizeNativePath,
  resolve as resolveNativePath
} from 'node:path';
import { isDeepStrictEqual } from 'node:util';

// Keep 0.150 for persistence; audited for additive 0.153, future versions need review.
// broad "best effort" coercion would turn an unproven image into project data.
export const CODEX_IMAGE_GENERATION_EVIDENCE_PROTOCOL = '0.150';
export const MAX_CODEX_IMAGE_GENERATION_EVIDENCE_JSON_BYTES = 32 * 1024 * 1024;

const VERIFIED_PROTOCOL_TOKEN = Object.freeze({
  version: 1,
  protocolVersion: CODEX_IMAGE_GENERATION_EVIDENCE_PROTOCOL,
  auditedSchemas: Object.freeze([
    'v2/ItemStartedNotification.json',
    'v2/ItemCompletedNotification.json',
    'v2/RawResponseItemCompletedNotification.json',
    'v2/ThreadReadResponse.json',
    'v2/TurnCompletedNotification.json'
  ])
});

// This is a capability token, not a serializable DTO.  Callers may use the
// parser only after their runtime gate has selected the audited 0.150 schema
// contract; look-alike/cloned JSON objects are deliberately rejected.
export const VERIFIED_CODEX_APP_SERVER_V0150_IMAGE_GENERATION_PROTOCOL =
  VERIFIED_PROTOCOL_TOKEN;

const MAX_IDENTIFIER_LENGTH = 512;
const MAX_STATUS_BYTES = 256;
const MAX_RESULT_BYTES = 24 * 1024 * 1024;
const MAX_REVISED_PROMPT_BYTES = 1024 * 1024;
const MAX_PATH_BYTES = 32 * 1024;
const MAX_FAILURE_LIMIT_ID_BYTES = 1024;
const MAX_JSON_DEPTH = 64;
const MAX_JSON_NODES = 100_000;
const MAX_OBJECT_PROPERTIES = 16_384;
const MAX_ARRAY_ENTRIES = 16_384;
const MAX_JSON_KEY_BYTES = 4096;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/u;
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const TERMINAL_TURN_STATUSES = new Set(['completed', 'interrupted', 'failed']);
const COLLECTOR_PRODUCED_EVIDENCE = new WeakSet();
const RESULT_DISPOSITIONS = new Set([
  'discarded_saved_path_present',
  'discarded_untrusted_protocol_result',
  'discarded_raw_protocol_result'
]);
const IMAGE_ITEM_KEYS = new Set([
  'failure', 'id', 'result', 'revisedPrompt', 'savedPath', 'status',
  'transparentBackground', 'type'
]);
const RAW_IMAGE_ITEM_KEYS = new Set([
  'id', 'internal_chat_message_metadata_passthrough', 'result',
  'revised_prompt', 'status', 'type'
]);
const FAILURE_KEYS = new Set(['limitId', 'resetsAt', 'type']);
const EXPECTED_IDENTITY_KEYS = new Set(['itemId', 'threadId', 'turnId']);
// App Server 0.150 emits lifecycle notifications with a transport timestamp
// alongside method/params. The generated Item*Notification schemas describe
// params only; the live JSONL envelope adds emittedAtMs.
const NOTIFICATION_KEYS = new Set(['emittedAtMs', 'jsonrpc', 'method', 'params']);
const ITEM_STARTED_PARAMS_KEYS = new Set(['item', 'startedAtMs', 'threadId', 'turnId']);
const ITEM_COMPLETED_PARAMS_KEYS = new Set(['completedAtMs', 'item', 'threadId', 'turnId']);
const RAW_COMPLETED_PARAMS_KEYS = new Set(['item', 'threadId', 'turnId']);
const TURN_COMPLETED_PARAMS_KEYS = new Set(['threadId', 'turn']);
const TURN_KEYS = new Set([
  'completedAt', 'durationMs', 'error', 'id', 'items', 'itemsView',
  'startedAt', 'status'
]);
const THREAD_READ_RESPONSE_KEYS = new Set(['thread']);
const THREAD_KEYS = new Set([
  'agentNickname', 'agentRole', 'canAcceptDirectInput', 'cliVersion',
  'createdAt', 'cwd', 'ephemeral', 'extra', 'forkedFromId', 'gitInfo',
  'historyMode', 'id', 'model', 'modelProvider', 'name', 'parentThreadId',
  'path', 'preview', 'projectId', 'reasoningEffort', 'recencyAt', 'section',
  'sectionEnteredAt', 'sessionId', 'source', 'status', 'threadSource',
  'turns', 'updatedAt'
]);
const COLLECTED_EVIDENCE_KEYS = new Set([
  'completedAtMs', 'evidenceComplete', 'failure', 'fileEvidenceProven',
  'itemId', 'missingEvidence', 'promptEvidence', 'protocolVersion',
  'rawResponseItemId', 'rawSupplementBound', 'resultEvidence',
  'resultPayloadRetained', 'revisedPrompt', 'savedPath', 'savedPathEvidence',
  'snapshots', 'startedAtMs', 'status', 'threadId', 'transparentBackground',
  'turnId', 'version'
]);
const COLLECTED_EVIDENCE_REQUIRED_KEYS = [...COLLECTED_EVIDENCE_KEYS];
const SAVED_PATH_EVIDENCE_KEYS = new Set([
  'disposition', 'fileEvidenceProven', 'nativeAbsolute', 'nativeCanonical',
  'structureOnly', 'value'
]);
const SNAPSHOT_EVIDENCE_KEYS = new Set([
  'itemId', 'protocolVersion', 'threadId', 'threadReadVerified',
  'turnCompletedVerified', 'turnId', 'turnStatus', 'version'
]);
const PROMPT_EVIDENCE_KEYS = new Set([
  'actualPrompt', 'actualPromptProven', 'revisedPrompt'
]);
const KNOWN_THREAD_ITEM_TYPES = new Set([
  'userMessage', 'hookPrompt', 'agentMessage', 'plan', 'reasoning',
  'commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall',
  'collabAgentToolCall', 'subAgentActivity', 'webSearch', 'imageView',
  'sleep', 'imageGeneration', 'enteredReviewMode', 'exitedReviewMode',
  'contextCompaction'
]);

const isRecord = (value) => value !== null && typeof value === 'object'
  && !Array.isArray(value);

const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key);

const utf8Length = (value) => Buffer.byteLength(value, 'utf8');

const freezeDeep = (value) => {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const entry of Array.isArray(value) ? value : Object.values(value)) freezeDeep(entry);
  return Object.freeze(value);
};

const errorDetails = (details) => freezeDeep({ ...(isRecord(details) ? details : {}) });

export class CodexImageGenerationEvidenceError extends Error {
  constructor(code, message, { cause = null, details = {} } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'CodexImageGenerationEvidenceError';
    this.code = code;
    this.details = errorDetails(details);
  }
}

const fail = (code, message, details = {}) => {
  throw new CodexImageGenerationEvidenceError(code, message, { details });
};

const requireVerifiedProtocol = (token) => {
  if (token !== VERIFIED_PROTOCOL_TOKEN) {
    fail(
      'CODEX_IMAGEGEN_EVIDENCE_PROTOCOL_UNVERIFIED',
      'ImageGen 证据解析要求显式使用已审计的 Codex App Server 0.150 schema token'
    );
  }
  return CODEX_IMAGE_GENERATION_EVIDENCE_PROTOCOL;
};

const assertExactKeys = (value, allowed, required, label) => {
  if (!isRecord(value)) {
    fail(
      'CODEX_IMAGEGEN_EVIDENCE_SCHEMA_DRIFT',
      `${label} 必须是已审计 schema 的 JSON 对象`
    );
  }
  const unknown = Object.keys(value).filter((key) => !allowed.has(key));
  const missing = required.filter((key) => !hasOwn(value, key));
  if (unknown.length > 0 || missing.length > 0) {
    fail(
      'CODEX_IMAGEGEN_EVIDENCE_SCHEMA_DRIFT',
      `${label} 与已审计的 Codex 0.150 schema 不一致`,
      { unknownKeys: unknown, missingKeys: missing }
    );
  }
  return value;
};

const assertPlainJson = (
  value,
  label,
  maximumBytes = MAX_CODEX_IMAGE_GENERATION_EVIDENCE_JSON_BYTES
) => {
  if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 1
    || maximumBytes > MAX_CODEX_IMAGE_GENERATION_EVIDENCE_JSON_BYTES) {
    throw new TypeError('maximumBytes must be a positive safe integer no larger than 32 MiB');
  }
  const seen = new Set();
  let nodes = 0;
  const visit = (entry, path, depth) => {
    nodes += 1;
    if (nodes > MAX_JSON_NODES || depth > MAX_JSON_DEPTH) {
      fail(
        'CODEX_IMAGEGEN_EVIDENCE_JSON_LIMIT_EXCEEDED',
        `${label} 超过安全 JSON 结构限制`,
        { path, maximumDepth: MAX_JSON_DEPTH, maximumNodes: MAX_JSON_NODES }
      );
    }
    if (entry === null || typeof entry === 'string' || typeof entry === 'boolean') return;
    if (typeof entry === 'number') {
      if (!Number.isFinite(entry)) {
        fail(
          'CODEX_IMAGEGEN_EVIDENCE_INVALID_JSON',
          `${label} 只能包含有限 JSON 数字`,
          { path }
        );
      }
      return;
    }
    if (typeof entry !== 'object') {
      fail(
        'CODEX_IMAGEGEN_EVIDENCE_INVALID_JSON',
        `${label} 只能包含 plain JSON 值`,
        { path, valueType: typeof entry }
      );
    }
    if (seen.has(entry)) {
      fail(
        'CODEX_IMAGEGEN_EVIDENCE_INVALID_JSON',
        `${label} 不得包含循环引用`,
        { path }
      );
    }
    seen.add(entry);
    if (Array.isArray(entry)) {
      if (entry.length > MAX_ARRAY_ENTRIES) {
        fail(
          'CODEX_IMAGEGEN_EVIDENCE_JSON_LIMIT_EXCEEDED',
          `${label} 数组超过安全条目限制`,
          { path, entryCount: entry.length, maximumEntries: MAX_ARRAY_ENTRIES }
        );
      }
      const ownNames = Object.getOwnPropertyNames(entry);
      const expectedNames = new Set([
        ...Array.from({ length: entry.length }, (_, index) => String(index)),
        'length'
      ]);
      if (ownNames.length !== expectedNames.size
        || ownNames.some((key) => !expectedNames.has(key))
        || Object.getOwnPropertySymbols(entry).length > 0) {
        fail(
          'CODEX_IMAGEGEN_EVIDENCE_INVALID_JSON',
          `${label} 数组必须是无空洞、无额外属性的 plain JSON 数组`,
          { path }
        );
      }
      for (let index = 0; index < entry.length; index += 1) {
        const descriptor = Object.getOwnPropertyDescriptor(entry, String(index));
        if (!descriptor?.enumerable || hasOwn(descriptor, 'get') || hasOwn(descriptor, 'set')) {
          fail(
            'CODEX_IMAGEGEN_EVIDENCE_INVALID_JSON',
            `${label} 数组含非 JSON 条目`,
            { path: `${path}[${index}]` }
          );
        }
        visit(descriptor.value, `${path}[${index}]`, depth + 1);
      }
    } else {
      const prototype = Object.getPrototypeOf(entry);
      if (prototype !== Object.prototype && prototype !== null) {
        fail(
          'CODEX_IMAGEGEN_EVIDENCE_INVALID_JSON',
          `${label} 必须是 plain JSON 对象`,
          { path }
        );
      }
      const symbols = Object.getOwnPropertySymbols(entry);
      const descriptors = Object.getOwnPropertyDescriptors(entry);
      const keys = Object.keys(descriptors);
      if (symbols.length > 0 || keys.length > MAX_OBJECT_PROPERTIES) {
        fail(
          'CODEX_IMAGEGEN_EVIDENCE_JSON_LIMIT_EXCEEDED',
          `${label} 对象超过安全属性限制或含 Symbol 属性`,
          { path, propertyCount: keys.length, maximumProperties: MAX_OBJECT_PROPERTIES }
        );
      }
      for (const key of keys) {
        const descriptor = descriptors[key];
        if (!descriptor.enumerable || hasOwn(descriptor, 'get') || hasOwn(descriptor, 'set')
          || utf8Length(key) > MAX_JSON_KEY_BYTES) {
          fail(
            'CODEX_IMAGEGEN_EVIDENCE_INVALID_JSON',
            `${label} 对象含非 JSON 属性`,
            { path, key }
          );
        }
        visit(descriptor.value, `${path}.${key}`, depth + 1);
      }
    }
    seen.delete(entry);
  };
  visit(value, '$', 0);
  let serialized;
  try {
    serialized = JSON.stringify(value);
  } catch (cause) {
    throw new CodexImageGenerationEvidenceError(
      'CODEX_IMAGEGEN_EVIDENCE_INVALID_JSON',
      `${label} 无法编码为 JSON`,
      { cause }
    );
  }
  if (typeof serialized !== 'string') {
    fail(
      'CODEX_IMAGEGEN_EVIDENCE_INVALID_JSON',
      `${label} 必须是 JSON 对象或数组`
    );
  }
  const byteLength = utf8Length(serialized);
  if (byteLength > maximumBytes) {
    fail(
      'CODEX_IMAGEGEN_EVIDENCE_JSON_TOO_LARGE',
      `${label} 超过安全 JSON 大小限制`,
      { byteLength, maximumBytes }
    );
  }
  return value;
};

const boundedString = (value, label, maximumBytes, { allowEmpty = false } = {}) => {
  if (typeof value !== 'string' || (!allowEmpty && value.length === 0)
    || utf8Length(value) > maximumBytes) {
    fail(
      'CODEX_IMAGEGEN_EVIDENCE_FIELD_INVALID',
      `${label} 必须是${allowEmpty ? '' : '非空'}且不超过 ${maximumBytes} 字节的字符串`,
      { label, maximumBytes }
    );
  }
  return value;
};

const identifier = (value, label) => {
  const normalized = boundedString(value, label, MAX_IDENTIFIER_LENGTH);
  if (CONTROL_CHARACTERS.test(normalized)) {
    fail(
      'CODEX_IMAGEGEN_EVIDENCE_IDENTITY_INVALID',
      `${label} 含控制字符`,
      { label }
    );
  }
  return normalized;
};

const nonNegativeSafeInteger = (value, label) => {
  if (!Number.isSafeInteger(value) || value < 0) {
    fail(
      'CODEX_IMAGEGEN_EVIDENCE_FIELD_INVALID',
      `${label} 必须是非负安全整数`,
      { label }
    );
  }
  return value;
};

const optionalNullableString = (value, label, maximumBytes) => {
  if (value === undefined || value === null) return null;
  return boundedString(value, label, maximumBytes, { allowEmpty: true });
};

const normalizeExpectedIdentity = (value, { requireItemId = true } = {}) => {
  if (value === null || value === undefined) return null;
  assertPlainJson(value, 'expected image generation identity', 16 * 1024);
  if (!isRecord(value)) {
    fail(
      'CODEX_IMAGEGEN_EVIDENCE_IDENTITY_INVALID',
      'expected image generation identity 必须是 plain JSON 对象'
    );
  }
  assertExactKeys(
    value,
    EXPECTED_IDENTITY_KEYS,
    requireItemId ? ['threadId', 'turnId', 'itemId'] : ['threadId', 'turnId'],
    'expected image generation identity'
  );
  const normalized = {
    threadId: identifier(value.threadId, 'expected.threadId'),
    turnId: identifier(value.turnId, 'expected.turnId'),
    itemId: value.itemId === null || value.itemId === undefined
      ? null
      : identifier(value.itemId, 'expected.itemId')
  };
  if (requireItemId && normalized.itemId === null) {
    fail(
      'CODEX_IMAGEGEN_EVIDENCE_IDENTITY_MISSING',
      '正式 ImageGen 证据必须绑定 expected.itemId'
    );
  }
  return freezeDeep(normalized);
};

const assertIdentityMatches = (actual, expected, source) => {
  if (!expected) return;
  for (const field of ['threadId', 'turnId', 'itemId']) {
    if (expected[field] === null || expected[field] === undefined) continue;
    if (actual[field] !== expected[field]) {
      fail(
        'CODEX_IMAGEGEN_EVIDENCE_IDENTITY_CONFLICT',
        `${source} 的 ${field} 与 expected identity 不一致`,
        { field, expected: expected[field], actual: actual[field] ?? null, source }
      );
    }
  }
};

const normalizeFailure = (value, label) => {
  if (value === undefined || value === null) return null;
  assertExactKeys(value, FAILURE_KEYS, ['limitId', 'type'], label);
  if (!isRecord(value) || value.type !== 'usageLimitExceeded') {
    fail(
      'CODEX_IMAGEGEN_EVIDENCE_FAILURE_INVALID',
      `${label} 不是 Codex 0.150 ImageGenerationFailure`,
      { failureType: isRecord(value) ? value.type ?? null : null }
    );
  }
  const resetsAt = value.resetsAt === undefined || value.resetsAt === null
    ? null
    : nonNegativeSafeInteger(value.resetsAt, `${label}.resetsAt`);
  return freezeDeep({
    type: 'usageLimitExceeded',
    limitId: boundedString(
      value.limitId,
      `${label}.limitId`,
      MAX_FAILURE_LIMIT_ID_BYTES
    ),
    resetsAt
  });
};

const normalizeSavedPath = (value, label) => {
  if (value === undefined || value === null) {
    return freezeDeep({
      value: null,
      disposition: 'absent',
      nativeAbsolute: false,
      nativeCanonical: false,
      structureOnly: true,
      fileEvidenceProven: false
    });
  }
  const pathValue = boundedString(value, label, MAX_PATH_BYTES);
  const nativeCanonical = normalizeNativePath(pathValue);
  if (CONTROL_CHARACTERS.test(pathValue) || !isAbsolute(pathValue)
    || nativeCanonical !== pathValue || resolveNativePath(pathValue) !== pathValue) {
    fail(
      'CODEX_IMAGEGEN_EVIDENCE_SAVED_PATH_INVALID',
      `${label} 必须是当前主机 native canonical absolute path 或 null`
    );
  }
  return freezeDeep({
    value: pathValue,
    disposition: 'structure_only',
    nativeAbsolute: true,
    nativeCanonical: true,
    structureOnly: true,
    fileEvidenceProven: false
  });
};

const summarizeResult = (value, label, savedPath, { raw = false } = {}) => {
  const normalized = boundedString(value, label, MAX_RESULT_BYTES, { allowEmpty: true });
  return freezeDeep({
    byteLength: utf8Length(normalized),
    sha256: createHash('sha256').update(normalized, 'utf8').digest('hex'),
    disposition: raw
      ? 'discarded_raw_protocol_result'
      : savedPath !== null
        ? 'discarded_saved_path_present'
        : 'discarded_untrusted_protocol_result',
    originalRetained: false
  });
};

const normalizeResultEvidence = (value, label) => {
  assertExactKeys(
    value,
    new Set(['byteLength', 'disposition', 'originalRetained', 'sha256']),
    ['byteLength', 'disposition', 'originalRetained', 'sha256'],
    label
  );
  if (!Number.isSafeInteger(value.byteLength) || value.byteLength < 0
    || value.byteLength > MAX_RESULT_BYTES
    || typeof value.sha256 !== 'string' || !SHA256_PATTERN.test(value.sha256)
    || !RESULT_DISPOSITIONS.has(value.disposition)
    || value.originalRetained !== false) {
    fail(
      'CODEX_IMAGEGEN_EVIDENCE_RESULT_SUMMARY_INVALID',
      `${label} 不是安全的 result 摘要`
    );
  }
  return freezeDeep({
    byteLength: value.byteLength,
    sha256: value.sha256,
    disposition: value.disposition,
    originalRetained: false
  });
};

const sameResultContent = (left, right) => left.byteLength === right.byteLength
  && left.sha256 === right.sha256;

const normalizeImageGenerationItem = (item, label) => {
  assertExactKeys(item, IMAGE_ITEM_KEYS, ['id', 'result', 'status', 'type'], label);
  if (!isRecord(item) || item.type !== 'imageGeneration') {
    fail(
      'CODEX_IMAGEGEN_EVIDENCE_ITEM_TYPE_INVALID',
      `${label} 必须是 Codex 0.150 type=imageGeneration item`,
      { itemType: isRecord(item) ? item.type ?? null : null }
    );
  }
  const transparentBackground = item.transparentBackground === undefined
    || item.transparentBackground === null
    ? null
    : item.transparentBackground;
  if (transparentBackground !== null && typeof transparentBackground !== 'boolean') {
    fail(
      'CODEX_IMAGEGEN_EVIDENCE_FIELD_INVALID',
      `${label}.transparentBackground 必须是 boolean 或 null`
    );
  }
  const savedPathEvidence = normalizeSavedPath(item.savedPath, `${label}.savedPath`);
  return freezeDeep({
    itemId: identifier(item.id, `${label}.id`),
    status: boundedString(item.status, `${label}.status`, MAX_STATUS_BYTES),
    resultEvidence: summarizeResult(
      item.result,
      `${label}.result`,
      savedPathEvidence.value
    ),
    revisedPrompt: optionalNullableString(
      item.revisedPrompt,
      `${label}.revisedPrompt`,
      MAX_REVISED_PROMPT_BYTES
    ),
    savedPath: savedPathEvidence.value,
    savedPathEvidence,
    fileEvidenceProven: false,
    failure: normalizeFailure(item.failure, `${label}.failure`),
    transparentBackground
  });
};

const notificationEnvelope = (
  notification,
  expectedMethod,
  paramsKeys,
  requiredParams
) => {
  assertPlainJson(notification, `${expectedMethod} notification`);
  assertExactKeys(notification, NOTIFICATION_KEYS, ['method', 'params'], `${expectedMethod} notification`);
  if (!isRecord(notification) || notification.method !== expectedMethod
    || !isRecord(notification.params)
    || (hasOwn(notification, 'jsonrpc') && notification.jsonrpc !== '2.0')) {
    fail(
      'CODEX_IMAGEGEN_EVIDENCE_NOTIFICATION_INVALID',
      `Codex App Server 0.150 ${expectedMethod} 通知结构无效`,
      { method: isRecord(notification) ? notification.method ?? null : null }
    );
  }
  if (hasOwn(notification, 'emittedAtMs')) {
    nonNegativeSafeInteger(
      notification.emittedAtMs,
      `${expectedMethod} notification.emittedAtMs`
    );
  }
  assertExactKeys(
    notification.params,
    paramsKeys,
    requiredParams,
    `${expectedMethod}.params`
  );
  return notification.params;
};

const itemNotificationIdentity = (params, item, expected, method) => {
  const identity = {
    threadId: identifier(params.threadId, `${method}.params.threadId`),
    turnId: identifier(params.turnId, `${method}.params.turnId`),
    itemId: identifier(item.id, `${method}.params.item.id`)
  };
  assertIdentityMatches(identity, expected, method);
  return freezeDeep(identity);
};

export const parseCodexAppServerV0150ImageGenerationItemNotification = (
  notification,
  expectedIdentity = null,
  protocolToken = null
) => {
  requireVerifiedProtocol(protocolToken);
  assertPlainJson(notification, 'image generation item notification');
  if (!isRecord(notification) || !['item/started', 'item/completed'].includes(notification.method)) {
    fail(
      'CODEX_IMAGEGEN_EVIDENCE_NOTIFICATION_UNSUPPORTED',
      '只接受 Codex App Server 0.150 item/started 或 item/completed ImageGen 通知',
      { method: isRecord(notification) ? notification.method ?? null : null }
    );
  }
  const method = notification.method;
  const params = notificationEnvelope(
    notification,
    method,
    method === 'item/started' ? ITEM_STARTED_PARAMS_KEYS : ITEM_COMPLETED_PARAMS_KEYS,
    method === 'item/started'
      ? ['item', 'startedAtMs', 'threadId', 'turnId']
      : ['completedAtMs', 'item', 'threadId', 'turnId']
  );
  if (!isRecord(params.item)) {
    fail(
      'CODEX_IMAGEGEN_EVIDENCE_NOTIFICATION_INVALID',
      `${method} 缺少完整 item`
    );
  }
  const expected = normalizeExpectedIdentity(expectedIdentity);
  const item = normalizeImageGenerationItem(params.item, `${method}.params.item`);
  const identity = itemNotificationIdentity(params, params.item, expected, method);
  if (identity.itemId !== item.itemId) {
    fail(
      'CODEX_IMAGEGEN_EVIDENCE_IDENTITY_CONFLICT',
      `${method} 规范化 item identity 不一致`
    );
  }
  if (method === 'item/started') {
    return freezeDeep({
      version: 1,
      protocolVersion: CODEX_IMAGE_GENERATION_EVIDENCE_PROTOCOL,
      kind: 'item/started',
      ...identity,
      startedAtMs: nonNegativeSafeInteger(params.startedAtMs, 'item/started.startedAtMs'),
      status: item.status,
      resultEvidence: item.resultEvidence,
      revisedPrompt: item.revisedPrompt,
      savedPath: item.savedPath,
      savedPathEvidence: item.savedPathEvidence,
      fileEvidenceProven: false,
      failure: item.failure,
      transparentBackground: item.transparentBackground
    });
  }
  return freezeDeep({
    version: 1,
    protocolVersion: CODEX_IMAGE_GENERATION_EVIDENCE_PROTOCOL,
    kind: 'item/completed',
    ...identity,
    completedAtMs: nonNegativeSafeInteger(
      params.completedAtMs,
      'item/completed.completedAtMs'
    ),
    status: item.status,
    resultEvidence: item.resultEvidence,
    revisedPrompt: item.revisedPrompt,
    savedPath: item.savedPath,
    savedPathEvidence: item.savedPathEvidence,
    fileEvidenceProven: false,
    failure: item.failure,
    transparentBackground: item.transparentBackground
  });
};

export const parseCodexAppServerV0150RawImageGenerationCompletedNotification = (
  notification,
  expectedIdentity = null,
  protocolToken = null
) => {
  requireVerifiedProtocol(protocolToken);
  const params = notificationEnvelope(
    notification,
    'rawResponseItem/completed',
    RAW_COMPLETED_PARAMS_KEYS,
    ['item', 'threadId', 'turnId']
  );
  const expected = normalizeExpectedIdentity(expectedIdentity, { requireItemId: false });
  assertExactKeys(
    params.item,
    RAW_IMAGE_ITEM_KEYS,
    ['result', 'status', 'type'],
    'rawResponseItem/completed.params.item'
  );
  if (!isRecord(params.item) || params.item.type !== 'image_generation_call') {
    fail(
      'CODEX_IMAGEGEN_EVIDENCE_RAW_ITEM_TYPE_INVALID',
      'rawResponseItem/completed 必须包含 type=image_generation_call item',
      { itemType: isRecord(params.item) ? params.item.type ?? null : null }
    );
  }
  const threadId = identifier(params.threadId, 'rawResponseItem/completed.params.threadId');
  const turnId = identifier(params.turnId, 'rawResponseItem/completed.params.turnId');
  const responseItemId = params.item.id === undefined || params.item.id === null
    ? null
    : identifier(params.item.id, 'rawResponseItem/completed.params.item.id');
  assertIdentityMatches(
    { threadId, turnId, itemId: responseItemId },
    expected && responseItemId === null ? { ...expected, itemId: null } : expected,
    'rawResponseItem/completed'
  );
  return freezeDeep({
    version: 1,
    protocolVersion: CODEX_IMAGE_GENERATION_EVIDENCE_PROTOCOL,
    kind: 'rawResponseItem/completed',
    threadId,
    turnId,
    responseItemId,
    responseItemIdentityPresent: responseItemId !== null,
    formalItemIdentityProven: responseItemId !== null
      && expected?.itemId === responseItemId,
    supplementEligible: responseItemId !== null
      && expected?.itemId === responseItemId,
    status: boundedString(
      params.item.status,
      'rawResponseItem/completed.params.item.status',
      MAX_STATUS_BYTES
    ),
    resultEvidence: summarizeResult(
      params.item.result,
      'rawResponseItem/completed.params.item.result',
      null,
      { raw: true }
    ),
    revisedPrompt: optionalNullableString(
      params.item.revised_prompt,
      'rawResponseItem/completed.params.item.revised_prompt',
      MAX_REVISED_PROMPT_BYTES
    )
  });
};

const completedEvidenceContent = (evidence, label) => {
  assertExactKeys(
    evidence,
    new Set([
      'completedAtMs', 'failure', 'fileEvidenceProven', 'itemId', 'kind',
      'protocolVersion', 'resultEvidence', 'revisedPrompt', 'savedPath',
      'savedPathEvidence', 'status', 'threadId', 'transparentBackground',
      'turnId', 'version'
    ]),
    [
      'completedAtMs', 'failure', 'fileEvidenceProven', 'itemId', 'kind',
      'protocolVersion', 'resultEvidence', 'revisedPrompt', 'savedPath',
      'savedPathEvidence', 'status', 'threadId', 'transparentBackground',
      'turnId', 'version'
    ],
    label
  );
  if (!isRecord(evidence) || evidence.version !== 1
    || evidence.protocolVersion !== CODEX_IMAGE_GENERATION_EVIDENCE_PROTOCOL
    || evidence.kind !== 'item/completed') {
    fail(
      'CODEX_IMAGEGEN_EVIDENCE_COMPLETED_ITEM_REQUIRED',
      `${label} 必须是规范化 item/completed 证据`
    );
  }
  const transparentBackground = evidence.transparentBackground === undefined
    || evidence.transparentBackground === null
    ? null
    : evidence.transparentBackground;
  if (transparentBackground !== null && typeof transparentBackground !== 'boolean') {
    fail(
      'CODEX_IMAGEGEN_EVIDENCE_FIELD_INVALID',
      `${label}.transparentBackground 必须是 boolean 或 null`
    );
  }
  if (evidence.fileEvidenceProven !== false) {
    fail(
      'CODEX_IMAGEGEN_EVIDENCE_FILE_PROOF_INVALID',
      `${label} 不得把协议 savedPath 冒充为文件证明`
    );
  }
  const savedPathEvidence = normalizeSavedPath(evidence.savedPath, `${label}.savedPath`);
  if (!isDeepStrictEqual(savedPathEvidence, evidence.savedPathEvidence)) {
    fail(
      'CODEX_IMAGEGEN_EVIDENCE_SAVED_PATH_INVALID',
      `${label}.savedPathEvidence 与 structure-only path 不一致`
    );
  }
  const resultEvidence = normalizeResultEvidence(
    evidence.resultEvidence,
    `${label}.resultEvidence`
  );
  const expectedResultDisposition = savedPathEvidence.value === null
    ? 'discarded_untrusted_protocol_result'
    : 'discarded_saved_path_present';
  if (resultEvidence.disposition !== expectedResultDisposition) {
    fail(
      'CODEX_IMAGEGEN_EVIDENCE_RESULT_SUMMARY_INVALID',
      `${label}.resultEvidence disposition 与 savedPath 结构不一致`
    );
  }
  return freezeDeep({
    itemId: identifier(evidence.itemId, `${label}.itemId`),
    status: boundedString(evidence.status, `${label}.status`, MAX_STATUS_BYTES),
    resultEvidence,
    revisedPrompt: optionalNullableString(
      evidence.revisedPrompt,
      `${label}.revisedPrompt`,
      MAX_REVISED_PROMPT_BYTES
    ),
    savedPath: savedPathEvidence.value,
    savedPathEvidence,
    fileEvidenceProven: false,
    failure: normalizeFailure(evidence.failure, `${label}.failure`),
    transparentBackground
  });
};

const uniqueSnapshotImageItem = (turn, source, expectedItem) => {
  assertExactKeys(turn, TURN_KEYS, ['id', 'items', 'status'], `${source}.turn`);
  if (!isRecord(turn) || !Array.isArray(turn.items)
    || (hasOwn(turn, 'itemsView') && turn.itemsView !== 'full')) {
    fail(
      'CODEX_IMAGEGEN_EVIDENCE_SNAPSHOT_INCOMPLETE',
      `${source} 必须提供 itemsView=full 的完整 turn.items`
    );
  }
  if (!TERMINAL_TURN_STATUSES.has(turn.status)) {
    fail(
      'CODEX_IMAGEGEN_EVIDENCE_SNAPSHOT_NOT_TERMINAL',
      `${source} 的 turn 不是可收尾终态`,
      { status: turn.status ?? null }
    );
  }
  const itemIds = new Set();
  const imageItems = [];
  for (const candidate of turn.items) {
    if (!isRecord(candidate)) {
      fail(
        'CODEX_IMAGEGEN_EVIDENCE_SNAPSHOT_INVALID',
        `${source} 的 turn.items 含非对象条目`
      );
    }
    if (typeof candidate.type !== 'string' || !KNOWN_THREAD_ITEM_TYPES.has(candidate.type)) {
      fail(
        'CODEX_IMAGEGEN_EVIDENCE_SCHEMA_DRIFT',
        `${source} 的 turn.items 出现未审计 item type`,
        { itemType: candidate.type ?? null }
      );
    }
    const candidateId = identifier(candidate.id, `${source}.turn.items[].id`);
    if (itemIds.has(candidateId)) {
      fail(
        'CODEX_IMAGEGEN_EVIDENCE_SNAPSHOT_AMBIGUOUS',
        `${source} 重复列出同一 item identity`,
        { itemId: candidateId }
      );
    }
    itemIds.add(candidateId);
    if (candidate.type === 'imageGeneration') {
      imageItems.push(normalizeImageGenerationItem(candidate, `${source}.imageGeneration`));
    }
  }
  if (imageItems.length !== 1) {
    fail(
      'CODEX_IMAGEGEN_EVIDENCE_SNAPSHOT_AMBIGUOUS',
      `${source} 无法唯一确认 ImageGen item`,
      { imageCandidateCount: imageItems.length }
    );
  }
  const [snapshotItem] = imageItems;
  if (snapshotItem.itemId !== expectedItem.itemId) {
    fail(
      'CODEX_IMAGEGEN_EVIDENCE_IDENTITY_CONFLICT',
      `${source} 的唯一 ImageGen itemId 与通知证据不一致`,
      { expectedItemId: expectedItem.itemId, actualItemId: snapshotItem.itemId }
    );
  }
  if (!isDeepStrictEqual(snapshotItem, expectedItem)) {
    fail(
      'CODEX_IMAGEGEN_EVIDENCE_SNAPSHOT_CONFLICT',
      `${source} 的 ImageGen 内容与 item/completed 通知不一致`,
      { itemId: expectedItem.itemId }
    );
  }
  return freezeDeep({
    status: turn.status,
    itemId: snapshotItem.itemId
  });
};

const verifyTurnCompletedSnapshot = (notification, identity, expectedItem) => {
  const params = notificationEnvelope(
    notification,
    'turn/completed',
    TURN_COMPLETED_PARAMS_KEYS,
    ['threadId', 'turn']
  );
  if (!isRecord(params.turn)) {
    fail(
      'CODEX_IMAGEGEN_EVIDENCE_SNAPSHOT_INVALID',
      'turn/completed 缺少完整 turn'
    );
  }
  const topThreadId = identifier(params.threadId, 'turn/completed.params.threadId');
  const turnId = identifier(params.turn.id, 'turn/completed.params.turn.id');
  assertIdentityMatches(
    { threadId: topThreadId, turnId, itemId: expectedItem.itemId },
    identity,
    'turn/completed snapshot'
  );
  return uniqueSnapshotImageItem(params.turn, 'turn/completed snapshot', expectedItem);
};

const verifyThreadReadSnapshot = (response, identity, expectedItem) => {
  assertPlainJson(response, 'thread/read response');
  assertExactKeys(response, THREAD_READ_RESPONSE_KEYS, ['thread'], 'thread/read response');
  if (!isRecord(response) || !isRecord(response.thread)
    || !Array.isArray(response.thread.turns)) {
    fail(
      'CODEX_IMAGEGEN_EVIDENCE_SNAPSHOT_INVALID',
      'thread/read response 缺少完整 thread.turns'
    );
  }
  assertExactKeys(response.thread, THREAD_KEYS, ['id', 'turns'], 'thread/read.thread');
  const threadId = identifier(response.thread.id, 'thread/read.thread.id');
  assertIdentityMatches(
    { threadId, turnId: identity.turnId, itemId: expectedItem.itemId },
    identity,
    'thread/read snapshot'
  );
  const matchingTurns = response.thread.turns.filter((turn) => (
    isRecord(turn) && turn.id === identity.turnId
  ));
  if (matchingTurns.length !== 1) {
    fail(
      'CODEX_IMAGEGEN_EVIDENCE_SNAPSHOT_AMBIGUOUS',
      'thread/read 无法唯一定位 exact turnId',
      { turnId: identity.turnId, candidateCount: matchingTurns.length }
    );
  }
  return uniqueSnapshotImageItem(
    matchingTurns[0],
    'thread/read snapshot',
    expectedItem
  );
};

export const crossCheckCodexAppServerV0150ImageGenerationSnapshots = ({
  completedEvidence,
  turnCompletedNotification = null,
  threadReadResponse = null,
  protocolToken = null
} = {}) => {
  requireVerifiedProtocol(protocolToken);
  assertPlainJson(completedEvidence, 'completed image generation evidence');
  const expectedItem = completedEvidenceContent(completedEvidence, 'completedEvidence');
  const identity = normalizeExpectedIdentity({
    threadId: completedEvidence.threadId,
    turnId: completedEvidence.turnId,
    itemId: completedEvidence.itemId
  });
  if (turnCompletedNotification === null && threadReadResponse === null) {
    fail(
      'CODEX_IMAGEGEN_EVIDENCE_SNAPSHOT_MISSING',
      '至少需要一份 turn/completed 或 thread/read snapshot 交叉核验证据'
    );
  }
  const turnCompleted = turnCompletedNotification === null
    ? null
    : verifyTurnCompletedSnapshot(turnCompletedNotification, identity, expectedItem);
  const threadRead = threadReadResponse === null
    ? null
    : verifyThreadReadSnapshot(threadReadResponse, identity, expectedItem);
  if (turnCompleted !== null && threadRead !== null
    && turnCompleted.status !== threadRead.status) {
    fail(
      'CODEX_IMAGEGEN_EVIDENCE_SNAPSHOT_CONFLICT',
      'turn/completed 与 thread/read 的 turn status 不一致',
      { turnCompletedStatus: turnCompleted.status, threadReadStatus: threadRead.status }
    );
  }
  return freezeDeep({
    version: 1,
    protocolVersion: CODEX_IMAGE_GENERATION_EVIDENCE_PROTOCOL,
    threadId: identity.threadId,
    turnId: identity.turnId,
    itemId: identity.itemId,
    turnCompletedVerified: turnCompleted !== null,
    threadReadVerified: threadRead !== null,
    turnStatus: turnCompleted?.status ?? threadRead?.status ?? null
  });
};

const mergeRawSupplement = (completed, raw) => {
  if (raw === null || raw.supplementEligible !== true) {
    return freezeDeep({
      status: completed.status,
      resultEvidence: completed.resultEvidence,
      revisedPrompt: completed.revisedPrompt,
      rawBound: false
    });
  }
  if (raw.status !== completed.status
    || !sameResultContent(raw.resultEvidence, completed.resultEvidence)
    || (raw.revisedPrompt !== null && completed.revisedPrompt !== null
      && raw.revisedPrompt !== completed.revisedPrompt)) {
    fail(
      'CODEX_IMAGEGEN_EVIDENCE_RAW_CONFLICT',
      'raw image_generation_call 与正式 item/completed 内容不一致',
      { responseItemId: raw.responseItemId }
    );
  }
  return freezeDeep({
    status: completed.status,
    resultEvidence: completed.resultEvidence,
    revisedPrompt: completed.revisedPrompt ?? raw.revisedPrompt,
    rawBound: true
  });
};

const validateLifecycle = (started, completed) => {
  if (started.kind !== 'item/started' || completed.kind !== 'item/completed'
    || started.threadId !== completed.threadId || started.turnId !== completed.turnId
    || started.itemId !== completed.itemId || started.startedAtMs > completed.completedAtMs) {
    fail(
      'CODEX_IMAGEGEN_EVIDENCE_LIFECYCLE_CONFLICT',
      'ImageGen item/started 与 item/completed 无法组成同一 exact lifecycle',
      {
        startedAtMs: started.startedAtMs,
        completedAtMs: completed.completedAtMs
      }
    );
  }
};

const combineSnapshotEvidence = (identity, turnCompleted, threadRead) => {
  if (turnCompleted === null && threadRead === null) return null;
  if (turnCompleted !== null && threadRead !== null
    && turnCompleted.turnStatus !== threadRead.turnStatus) {
    fail(
      'CODEX_IMAGEGEN_EVIDENCE_SNAPSHOT_CONFLICT',
      'turn/completed 与 thread/read 的 turn status 不一致',
      {
        turnCompletedStatus: turnCompleted.turnStatus,
        threadReadStatus: threadRead.turnStatus
      }
    );
  }
  return freezeDeep({
    version: 1,
    protocolVersion: CODEX_IMAGE_GENERATION_EVIDENCE_PROTOCOL,
    threadId: identity.threadId,
    turnId: identity.turnId,
    itemId: identity.itemId,
    turnCompletedVerified: turnCompleted !== null,
    threadReadVerified: threadRead !== null,
    turnStatus: turnCompleted?.turnStatus ?? threadRead?.turnStatus ?? null
  });
};

const assembleCollectedEvidence = ({
  started,
  completed,
  raw,
  turnCompleted,
  threadRead
}) => {
  validateLifecycle(started, completed);
  const merged = mergeRawSupplement(completed, raw);
  const identity = freezeDeep({
    threadId: completed.threadId,
    turnId: completed.turnId,
    itemId: completed.itemId
  });
  const snapshots = combineSnapshotEvidence(identity, turnCompleted, threadRead);
  const evidence = freezeDeep({
    version: 1,
    protocolVersion: CODEX_IMAGE_GENERATION_EVIDENCE_PROTOCOL,
    threadId: completed.threadId,
    turnId: completed.turnId,
    itemId: completed.itemId,
    startedAtMs: started.startedAtMs,
    completedAtMs: completed.completedAtMs,
    status: merged.status,
    resultEvidence: merged.resultEvidence,
    resultPayloadRetained: false,
    revisedPrompt: merged.revisedPrompt,
    savedPath: completed.savedPath,
    savedPathEvidence: completed.savedPathEvidence,
    fileEvidenceProven: false,
    failure: completed.failure,
    transparentBackground: completed.transparentBackground,
    rawResponseItemId: raw?.responseItemId ?? null,
    rawSupplementBound: merged.rawBound,
    snapshots,
    promptEvidence: freezeDeep({
      actualPrompt: null,
      actualPromptProven: false,
      revisedPrompt: merged.revisedPrompt
    }),
    evidenceComplete: false,
    missingEvidence: freezeDeep(['actualPrompt', 'trustedFileReceipt'])
  });
  COLLECTOR_PRODUCED_EVIDENCE.add(evidence);
  return evidence;
};

const accumulatorMutationResult = (kind, duplicate) => freezeDeep({
  kind,
  accepted: duplicate !== true,
  duplicate: duplicate === true
});

export const createCodexAppServerV0150ImageGenerationEvidenceAccumulator = ({
  expectedIdentity,
  protocolToken = null
} = {}) => {
  requireVerifiedProtocol(protocolToken);
  const expected = normalizeExpectedIdentity(expectedIdentity);
  const slots = {
    started: null,
    completed: null,
    raw: null,
    turnCompleted: null,
    threadRead: null
  };
  let blocked = null;

  const assertNotBlocked = () => {
    if (blocked !== null) throw blocked;
  };

  const poison = (error) => {
    if (blocked === null) {
      blocked = error instanceof CodexImageGenerationEvidenceError
        ? error
        : new CodexImageGenerationEvidenceError(
          'CODEX_IMAGEGEN_EVIDENCE_ACCUMULATOR_FAILED',
          'ImageGen 证据 accumulator 发生未分类失败',
          { cause: error }
        );
    }
    throw blocked;
  };

  const runMutation = (operation) => {
    assertNotBlocked();
    try {
      return operation();
    } catch (error) {
      return poison(error);
    }
  };

  const record = (slot, value, conflictCode, conflictMessage) => {
    if (slots[slot] === null) {
      slots[slot] = value;
      return accumulatorMutationResult(value.kind ?? slot, false);
    }
    if (isDeepStrictEqual(slots[slot], value)) {
      return accumulatorMutationResult(value.kind ?? slot, true);
    }
    fail(conflictCode, conflictMessage, {
      threadId: expected.threadId,
      turnId: expected.turnId,
      itemId: expected.itemId
    });
  };

  const bindFormalItem = (parsed, source) => {
    if (parsed.threadId !== expected.threadId || parsed.turnId !== expected.turnId) {
      fail(
        'CODEX_IMAGEGEN_EVIDENCE_IDENTITY_CONFLICT',
        `${source} 不属于 accumulator 的 exact thread/turn`
      );
    }
    if (parsed.itemId !== expected.itemId) {
      fail(
        'CODEX_IMAGEGEN_EVIDENCE_MULTIPLE_IMAGE_CANDIDATES',
        `${source} 出现 accumulator 目标外的第二个 ImageGen item`,
        { expectedItemId: expected.itemId, candidateItemId: parsed.itemId }
      );
    }
    return parsed;
  };

  const addItemNotification = (notification) => runMutation(() => {
    const parsed = bindFormalItem(
      parseCodexAppServerV0150ImageGenerationItemNotification(
        notification,
        null,
        protocolToken
      ),
      notification?.method ?? 'item notification'
    );
    const slot = parsed.kind === 'item/started' ? 'started' : 'completed';
    const outcome = record(
      slot,
      parsed,
      'CODEX_IMAGEGEN_EVIDENCE_DUPLICATE_CONFLICT',
      `${parsed.kind} 对同一 exact identity 提供了不一致内容`
    );
    if (slots.started !== null && slots.completed !== null) {
      validateLifecycle(slots.started, slots.completed);
    }
    if (slots.completed !== null && slots.raw !== null) {
      mergeRawSupplement(slots.completed, slots.raw);
    }
    return outcome;
  });

  const addRawCompletedNotification = (notification) => runMutation(() => {
    const parsed = parseCodexAppServerV0150RawImageGenerationCompletedNotification(
      notification,
      null,
      protocolToken
    );
    if (parsed.threadId !== expected.threadId || parsed.turnId !== expected.turnId) {
      fail(
        'CODEX_IMAGEGEN_EVIDENCE_IDENTITY_CONFLICT',
        'raw response 不属于 accumulator 的 exact thread/turn'
      );
    }
    if (parsed.responseItemId !== null && parsed.responseItemId !== expected.itemId) {
      fail(
        'CODEX_IMAGEGEN_EVIDENCE_MULTIPLE_RAW_CANDIDATES',
        'raw response 出现 accumulator 目标外的第二个 response item',
        {
          expectedItemId: expected.itemId,
          candidateItemId: parsed.responseItemId
        }
      );
    }
    const bound = freezeDeep({
      ...parsed,
      formalItemIdentityProven: parsed.responseItemId === expected.itemId,
      supplementEligible: parsed.responseItemId === expected.itemId
    });
    const outcome = record(
      'raw',
      bound,
      'CODEX_IMAGEGEN_EVIDENCE_MULTIPLE_RAW_CANDIDATES',
      '同一 exact identity 收到多个不一致 raw image_generation_call candidate'
    );
    if (slots.completed !== null) mergeRawSupplement(slots.completed, slots.raw);
    return outcome;
  });

  const requireCompletedForSnapshot = () => {
    if (slots.completed === null) {
      fail(
        'CODEX_IMAGEGEN_EVIDENCE_ACCUMULATOR_ORDER_INVALID',
        '必须先登记 exact item/completed，再交叉核验 terminal snapshot'
      );
    }
  };

  const addTurnCompletedNotification = (notification) => runMutation(() => {
    requireCompletedForSnapshot();
    const verified = crossCheckCodexAppServerV0150ImageGenerationSnapshots({
      completedEvidence: slots.completed,
      turnCompletedNotification: notification,
      protocolToken
    });
    const outcome = record(
      'turnCompleted',
      verified,
      'CODEX_IMAGEGEN_EVIDENCE_DUPLICATE_CONFLICT',
      '同一 exact identity 收到不一致的 turn/completed snapshot'
    );
    combineSnapshotEvidence(expected, slots.turnCompleted, slots.threadRead);
    return outcome;
  });

  const addThreadReadResponse = (response) => runMutation(() => {
    requireCompletedForSnapshot();
    const verified = crossCheckCodexAppServerV0150ImageGenerationSnapshots({
      completedEvidence: slots.completed,
      threadReadResponse: response,
      protocolToken
    });
    const outcome = record(
      'threadRead',
      verified,
      'CODEX_IMAGEGEN_EVIDENCE_DUPLICATE_CONFLICT',
      '同一 exact identity 收到不一致的 thread/read snapshot'
    );
    combineSnapshotEvidence(expected, slots.turnCompleted, slots.threadRead);
    return outcome;
  });

  const addNotification = (notification) => runMutation(() => {
    const method = isRecord(notification) ? notification.method : null;
    if (method === 'item/started' || method === 'item/completed') {
      return addItemNotification(notification);
    }
    if (method === 'rawResponseItem/completed') {
      return addRawCompletedNotification(notification);
    }
    if (method === 'turn/completed') return addTurnCompletedNotification(notification);
    fail(
      'CODEX_IMAGEGEN_EVIDENCE_NOTIFICATION_UNSUPPORTED',
      'ImageGen evidence accumulator 收到未审计通知',
      { method }
    );
  });

  const build = () => {
    assertNotBlocked();
    if (slots.started === null || slots.completed === null) {
      fail(
        'CODEX_IMAGEGEN_EVIDENCE_LIFECYCLE_INCOMPLETE',
        'ImageGen evidence accumulator 尚未同时取得 item/started 与 item/completed'
      );
    }
    try {
      return assembleCollectedEvidence({
        started: slots.started,
        completed: slots.completed,
        raw: slots.raw,
        turnCompleted: slots.turnCompleted,
        threadRead: slots.threadRead
      });
    } catch (error) {
      return poison(error);
    }
  };

  const state = () => freezeDeep({
    version: 1,
    protocolVersion: CODEX_IMAGE_GENERATION_EVIDENCE_PROTOCOL,
    threadId: expected.threadId,
    turnId: expected.turnId,
    itemId: expected.itemId,
    blocked: blocked !== null,
    blockedCode: blocked?.code ?? null,
    startedObserved: slots.started !== null,
    completedObserved: slots.completed !== null,
    rawCandidateObserved: slots.raw !== null,
    turnCompletedObserved: slots.turnCompleted !== null,
    threadReadObserved: slots.threadRead !== null,
    resultPayloadRetained: false
  });

  return Object.freeze({
    addItemNotification,
    addRawCompletedNotification,
    addTurnCompletedNotification,
    addThreadReadResponse,
    addNotification,
    build,
    state
  });
};

export const collectCodexAppServerV0150ImageGenerationEvidence = ({
  expectedIdentity,
  startedNotification,
  completedNotification,
  rawCompletedNotification = null,
  turnCompletedNotification = null,
  threadReadResponse = null,
  protocolToken = null
} = {}) => {
  const accumulator = createCodexAppServerV0150ImageGenerationEvidenceAccumulator({
    expectedIdentity,
    protocolToken
  });
  accumulator.addItemNotification(startedNotification);
  accumulator.addItemNotification(completedNotification);
  if (rawCompletedNotification !== null) {
    accumulator.addRawCompletedNotification(rawCompletedNotification);
  }
  if (turnCompletedNotification !== null) {
    accumulator.addTurnCompletedNotification(turnCompletedNotification);
  }
  if (threadReadResponse !== null) accumulator.addThreadReadResponse(threadReadResponse);
  return accumulator.build();
};

/**
 * Rebuilds the formal item lifecycle from one exact, full, terminal
 * `thread/read` snapshot after a process restart. The snapshot remains the
 * identity/content authority; caller timestamps are used only to restore the
 * monotonic notification chronology that is not serialized in thread/read.
 */
export const collectCodexAppServerV0150ImageGenerationEvidenceFromThreadRead = ({
  threadId,
  turnId,
  itemId = null,
  threadReadResponse,
  startedAtMs,
  completedAtMs,
  rawCompletedNotification = null,
  protocolToken = null
} = {}) => {
  requireVerifiedProtocol(protocolToken);
  const expectedThreadId = identifier(threadId, 'threadId');
  const expectedTurnId = identifier(turnId, 'turnId');
  const expectedItemId = itemId === null ? null : identifier(itemId, 'itemId');
  const start = nonNegativeSafeInteger(startedAtMs, 'startedAtMs');
  const completed = nonNegativeSafeInteger(completedAtMs, 'completedAtMs');
  if (completed < start) {
    fail(
      'CODEX_IMAGEGEN_EVIDENCE_LIFECYCLE_CONFLICT',
      'thread/read recovery completion time predates the persisted turn start'
    );
  }
  assertPlainJson(threadReadResponse, 'thread/read response');
  assertExactKeys(threadReadResponse, THREAD_READ_RESPONSE_KEYS, ['thread'], 'thread/read response');
  const thread = threadReadResponse.thread;
  if (!isRecord(thread) || !Array.isArray(thread.turns)) {
    fail('CODEX_IMAGEGEN_EVIDENCE_SNAPSHOT_INVALID', 'thread/read response 缺少完整 thread.turns');
  }
  assertExactKeys(thread, THREAD_KEYS, ['id', 'turns'], 'thread/read.thread');
  if (identifier(thread.id, 'thread/read.thread.id') !== expectedThreadId) {
    fail('CODEX_IMAGEGEN_EVIDENCE_IDENTITY_CONFLICT', 'thread/read 不属于 expected threadId');
  }
  const turns = thread.turns.filter((turn) => isRecord(turn) && turn.id === expectedTurnId);
  if (turns.length !== 1) {
    fail(
      'CODEX_IMAGEGEN_EVIDENCE_SNAPSHOT_AMBIGUOUS',
      'thread/read 无法唯一定位 exact turnId',
      { turnId: expectedTurnId, candidateCount: turns.length }
    );
  }
  const [turn] = turns;
  assertExactKeys(turn, TURN_KEYS, ['id', 'items', 'status'], 'thread/read.turn');
  if (!Array.isArray(turn.items) || (hasOwn(turn, 'itemsView') && turn.itemsView !== 'full')) {
    fail('CODEX_IMAGEGEN_EVIDENCE_SNAPSHOT_INCOMPLETE', 'thread/read turn 必须包含 full items');
  }
  if (!TERMINAL_TURN_STATUSES.has(turn.status)) {
    fail('CODEX_IMAGEGEN_EVIDENCE_SNAPSHOT_NOT_TERMINAL', 'thread/read turn 尚未终止');
  }
  const imageItems = turn.items.filter((candidate) => candidate?.type === 'imageGeneration');
  if (imageItems.length !== 1) {
    fail(
      'CODEX_IMAGEGEN_EVIDENCE_SNAPSHOT_AMBIGUOUS',
      'thread/read exact turn 无法唯一确认 ImageGen item',
      { imageCandidateCount: imageItems.length }
    );
  }
  const [imageItem] = imageItems;
  const observedItemId = identifier(imageItem.id, 'thread/read.imageGeneration.id');
  if (expectedItemId !== null && observedItemId !== expectedItemId) {
    fail('CODEX_IMAGEGEN_EVIDENCE_IDENTITY_CONFLICT', 'thread/read itemId 与 receipt 不一致');
  }
  const expectedIdentity = {
    threadId: expectedThreadId,
    turnId: expectedTurnId,
    itemId: observedItemId
  };
  const accumulator = createCodexAppServerV0150ImageGenerationEvidenceAccumulator({
    expectedIdentity,
    protocolToken
  });
  accumulator.addItemNotification({
    method: 'item/started',
    params: {
      threadId: expectedThreadId,
      turnId: expectedTurnId,
      item: imageItem,
      startedAtMs: start
    }
  });
  accumulator.addItemNotification({
    method: 'item/completed',
    params: {
      threadId: expectedThreadId,
      turnId: expectedTurnId,
      item: imageItem,
      completedAtMs: completed
    }
  });
  accumulator.addThreadReadResponse(threadReadResponse);
  if (rawCompletedNotification !== null) {
    accumulator.addRawCompletedNotification(rawCompletedNotification);
  }
  return accumulator.build();
};

const normalizeCollectedSnapshotEvidence = (value, expected) => {
  if (value === null) return null;
  assertExactKeys(
    value,
    SNAPSHOT_EVIDENCE_KEYS,
    [...SNAPSHOT_EVIDENCE_KEYS],
    'collectedEvidence.snapshots'
  );
  if (value.version !== 1
    || value.protocolVersion !== CODEX_IMAGE_GENERATION_EVIDENCE_PROTOCOL) {
    fail(
      'CODEX_IMAGEGEN_EVIDENCE_SCHEMA_DRIFT',
      'collectedEvidence.snapshots 协议版本无效'
    );
  }
  const identity = normalizeExpectedIdentity({
    threadId: value.threadId,
    turnId: value.turnId,
    itemId: value.itemId
  });
  assertIdentityMatches(identity, expected, 'collectedEvidence.snapshots');
  if (typeof value.turnCompletedVerified !== 'boolean'
    || typeof value.threadReadVerified !== 'boolean'
    || (!value.turnCompletedVerified && !value.threadReadVerified)
    || !TERMINAL_TURN_STATUSES.has(value.turnStatus)) {
    fail(
      'CODEX_IMAGEGEN_EVIDENCE_SNAPSHOT_INVALID',
      'collectedEvidence.snapshots 缺少已证明的 terminal snapshot'
    );
  }
  return freezeDeep({
    version: 1,
    protocolVersion: CODEX_IMAGE_GENERATION_EVIDENCE_PROTOCOL,
    threadId: identity.threadId,
    turnId: identity.turnId,
    itemId: identity.itemId,
    turnCompletedVerified: value.turnCompletedVerified,
    threadReadVerified: value.threadReadVerified,
    turnStatus: value.turnStatus
  });
};

export const normalizeCodexAppServerV0150CollectedImageGenerationEvidence = (
  value,
  { expectedIdentity, protocolToken = null } = {}
) => {
  requireVerifiedProtocol(protocolToken);
  assertPlainJson(value, 'collected ImageGen evidence', 4 * 1024 * 1024);
  assertExactKeys(
    value,
    COLLECTED_EVIDENCE_KEYS,
    COLLECTED_EVIDENCE_REQUIRED_KEYS,
    'collected ImageGen evidence'
  );
  const expected = normalizeExpectedIdentity(expectedIdentity);
  if (value.version !== 1
    || value.protocolVersion !== CODEX_IMAGE_GENERATION_EVIDENCE_PROTOCOL) {
    fail(
      'CODEX_IMAGEGEN_EVIDENCE_SCHEMA_DRIFT',
      'collected ImageGen evidence 协议版本无效'
    );
  }
  const identity = normalizeExpectedIdentity({
    threadId: value.threadId,
    turnId: value.turnId,
    itemId: value.itemId
  });
  assertIdentityMatches(identity, expected, 'collected ImageGen evidence');
  const startedAtMs = nonNegativeSafeInteger(
    value.startedAtMs,
    'collectedEvidence.startedAtMs'
  );
  const completedAtMs = nonNegativeSafeInteger(
    value.completedAtMs,
    'collectedEvidence.completedAtMs'
  );
  if (startedAtMs > completedAtMs) {
    fail(
      'CODEX_IMAGEGEN_EVIDENCE_LIFECYCLE_CONFLICT',
      'collected ImageGen evidence 的 completedAtMs 早于 startedAtMs'
    );
  }
  const status = boundedString(
    value.status,
    'collectedEvidence.status',
    MAX_STATUS_BYTES
  );
  const revisedPrompt = optionalNullableString(
    value.revisedPrompt,
    'collectedEvidence.revisedPrompt',
    MAX_REVISED_PROMPT_BYTES
  );
  const savedPathEvidence = normalizeSavedPath(
    value.savedPath,
    'collectedEvidence.savedPath'
  );
  assertExactKeys(
    value.savedPathEvidence,
    SAVED_PATH_EVIDENCE_KEYS,
    [...SAVED_PATH_EVIDENCE_KEYS],
    'collectedEvidence.savedPathEvidence'
  );
  if (!isDeepStrictEqual(savedPathEvidence, value.savedPathEvidence)
    || value.fileEvidenceProven !== false) {
    fail(
      'CODEX_IMAGEGEN_EVIDENCE_FILE_PROOF_INVALID',
      'collected ImageGen evidence 只能携带 structure-only savedPath'
    );
  }
  const resultEvidence = normalizeResultEvidence(
    value.resultEvidence,
    'collectedEvidence.resultEvidence'
  );
  const expectedDisposition = savedPathEvidence.value === null
    ? 'discarded_untrusted_protocol_result'
    : 'discarded_saved_path_present';
  if (resultEvidence.disposition !== expectedDisposition
    || value.resultPayloadRetained !== false) {
    fail(
      'CODEX_IMAGEGEN_EVIDENCE_RESULT_SUMMARY_INVALID',
      'collected ImageGen evidence 不得保留原始 result payload'
    );
  }
  const transparentBackground = value.transparentBackground === null
    ? null
    : value.transparentBackground;
  if (transparentBackground !== null && typeof transparentBackground !== 'boolean') {
    fail(
      'CODEX_IMAGEGEN_EVIDENCE_FIELD_INVALID',
      'collectedEvidence.transparentBackground 必须是 boolean 或 null'
    );
  }
  const failure = normalizeFailure(value.failure, 'collectedEvidence.failure');
  const rawResponseItemId = value.rawResponseItemId === null
    ? null
    : identifier(value.rawResponseItemId, 'collectedEvidence.rawResponseItemId');
  if (typeof value.rawSupplementBound !== 'boolean'
    || (value.rawSupplementBound
      ? rawResponseItemId !== identity.itemId
      : rawResponseItemId !== null)) {
    fail(
      'CODEX_IMAGEGEN_EVIDENCE_RAW_IDENTITY_INVALID',
      'collected ImageGen evidence 的 raw binding 不是 exact item identity'
    );
  }
  const snapshots = normalizeCollectedSnapshotEvidence(value.snapshots, expected);
  assertExactKeys(
    value.promptEvidence,
    PROMPT_EVIDENCE_KEYS,
    [...PROMPT_EVIDENCE_KEYS],
    'collectedEvidence.promptEvidence'
  );
  if (value.promptEvidence.actualPrompt !== null
    || value.promptEvidence.actualPromptProven !== false
    || value.promptEvidence.revisedPrompt !== revisedPrompt
    || value.evidenceComplete !== false
    || !isDeepStrictEqual(
      value.missingEvidence,
      ['actualPrompt', 'trustedFileReceipt']
    )) {
    fail(
      'CODEX_IMAGEGEN_PROMPT_EVIDENCE_INCOMPLETE',
      'collected ImageGen evidence 不得宣称 actual Prompt 或完整文件证据'
    );
  }
  return freezeDeep({
    version: 1,
    protocolVersion: CODEX_IMAGE_GENERATION_EVIDENCE_PROTOCOL,
    threadId: identity.threadId,
    turnId: identity.turnId,
    itemId: identity.itemId,
    startedAtMs,
    completedAtMs,
    status,
    resultEvidence,
    resultPayloadRetained: false,
    revisedPrompt,
    savedPath: savedPathEvidence.value,
    savedPathEvidence,
    fileEvidenceProven: false,
    failure,
    transparentBackground,
    rawResponseItemId,
    rawSupplementBound: value.rawSupplementBound,
    snapshots,
    promptEvidence: freezeDeep({
      actualPrompt: null,
      actualPromptProven: false,
      revisedPrompt
    }),
    evidenceComplete: false,
    missingEvidence: freezeDeep(['actualPrompt', 'trustedFileReceipt'])
  });
};

/**
 * Live receipt boundary. Unlike the structural normalizer above, this entry
 * point requires the exact deeply-frozen object produced by this module's
 * accumulator/collector in the current process. JSON serialization, cloning,
 * or a look-alike object deliberately loses provenance. Recovery must reread
 * the exact App Server thread/turn/item evidence and collect it again.
 *
 * The brand proves collector provenance, not network authenticity. Production
 * wiring must still keep raw App Server notifications behind its managed
 * connection boundary.
 */
export const normalizeCodexAppServerV0150CollectorProducedImageGenerationEvidence = (
  value,
  options = {}
) => {
  if (value === null || typeof value !== 'object'
    || !COLLECTOR_PRODUCED_EVIDENCE.has(value)) {
    fail(
      'CODEX_IMAGEGEN_EVIDENCE_PROVENANCE_REQUIRED',
      'ImageGen receipt 只接受当前进程 accumulator/collector 产生的 exact evidence；恢复时必须重新读取 App Server 证据'
    );
  }
  return normalizeCodexAppServerV0150CollectedImageGenerationEvidence(value, options);
};

export const requireCompleteCodexImageGenerationEvidence = (evidence) => {
  assertPlainJson(evidence, 'image generation evidence');
  fail(
    'CODEX_IMAGEGEN_PROMPT_EVIDENCE_INCOMPLETE',
    'Codex 0.150 item/raw/snapshot schema 不包含 actual original prompt，不能据此宣称 Prompt 证据完整',
    { missingEvidence: Array.isArray(evidence?.missingEvidence) ? evidence.missingEvidence : [] }
  );
};
