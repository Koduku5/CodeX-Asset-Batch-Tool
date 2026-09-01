import { isAbsolute } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import {
  ManagedCodexThreadLifecycleError,
  createManagedCodexThreadLifecycle,
  prependManagedCodexWarning
} from '../managed-codex-thread-lifecycle.mjs';

export const MAX_INLINE_CLASSIFICATION_JSON_BYTES = 1024 * 1024;

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/u;
const MAX_IDENTIFIER_LENGTH = 512;
const SAFE_ITEM_TYPES = new Set(['agentMessage', 'reasoning']);
const INPUT_SNAPSHOT_ITEM_TYPES = new Set(['userMessage', 'hookPrompt']);
const TOOL_ITEM_TYPES = new Set([
  'commandExecution',
  'fileChange',
  'mcpToolCall',
  'dynamicToolCall',
  'collabAgentToolCall',
  'subAgentActivity',
  'webSearch',
  'imageView',
  'imageGeneration',
  'sleep'
]);
const SAFE_DELTA_METHOD_TYPES = new Map([
  ['item/agentMessage/delta', 'agentMessage'],
  ['item/reasoning/summaryTextDelta', 'reasoning'],
  ['item/reasoning/summaryPartAdded', 'reasoning'],
  ['item/reasoning/textDelta', 'reasoning']
]);
const TOOL_NOTIFICATION_PREFIXES = Object.freeze([
  'item/commandExecution/',
  'item/fileChange/',
  'item/mcpToolCall/'
]);

const isRecord = (value) => value !== null && typeof value === 'object'
  && !Array.isArray(value);

const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key);

const isAbortSignalLike = (value) => value === null || value === undefined
  || (isRecord(value) && typeof value.aborted === 'boolean'
    && typeof value.addEventListener === 'function'
    && typeof value.removeEventListener === 'function');

const safeClone = (value, label) => {
  try {
    return structuredClone(value);
  } catch (error) {
    throw new TypeError(`${label} must be structured-cloneable`, { cause: error });
  }
};

const requiredId = (value, label) => {
  if (typeof value !== 'string' || value.length === 0
    || value.length > MAX_IDENTIFIER_LENGTH || CONTROL_CHARACTERS.test(value)) {
    throw new PromptBranchAppServerAttemptError(
      'CODEX_CLASSIFICATION_NOTIFICATION_INVALID',
      `Codex App Server 0.150 ${label} 无效`
    );
  }
  return value;
};

const canonicalJsonValue = (value, path, seen, depth) => {
  if (depth > 64) {
    throw new PromptBranchAppServerAttemptError(
      'CODEX_CLASSIFICATION_INLINE_INPUT_INVALID',
      `分类内联输入 ${path} 超过 JSON 嵌套限制`
    );
  }
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new PromptBranchAppServerAttemptError(
        'CODEX_CLASSIFICATION_INLINE_INPUT_INVALID',
        `分类内联输入 ${path} 含非有限数字`
      );
    }
    return value;
  }
  if (typeof value !== 'object') {
    throw new PromptBranchAppServerAttemptError(
      'CODEX_CLASSIFICATION_INLINE_INPUT_INVALID',
      `分类内联输入 ${path} 只能包含 JSON 值`
    );
  }
  if (seen.has(value)) {
    throw new PromptBranchAppServerAttemptError(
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
      throw new PromptBranchAppServerAttemptError(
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

export class PromptBranchAppServerAttemptError extends Error {
  constructor(code, message, {
    cause = null,
    details = {},
    retryableToolViolation = false
  } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'PromptBranchAppServerAttemptError';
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
    throw new PromptBranchAppServerAttemptError(
      'CODEX_CLASSIFICATION_INLINE_INPUT_TOO_LARGE',
      '分类内联 canonical UTF-8 JSON 超过 1 MiB，已在 App Server RPC 前阻断',
      { details: { byteLength, maximumBytes } }
    );
  }
  return Object.freeze({ canonical, byteLength });
};

// This parser intentionally names the locally verified protocol version.  Its
// shapes come from `codex 0.150 app-server generate-ts --experimental`; adding
// a future item kind requires an explicit review instead of silently widening
// the classification tool boundary.
export const parseCodexAppServerV0150ClassificationNotification = (notification) => {
  if (!isRecord(notification) || typeof notification.method !== 'string'
    || notification.method.length === 0 || !isRecord(notification.params)) {
    throw new PromptBranchAppServerAttemptError(
      'CODEX_CLASSIFICATION_NOTIFICATION_INVALID',
      'Codex App Server 0.150 分类通知结构无效'
    );
  }
  const { method, params } = notification;
  const item = isRecord(params.item) ? params.item : null;
  const turn = isRecord(params.turn) ? params.turn : null;
  const threadId = typeof params.threadId === 'string' ? params.threadId : null;
  const topLevelTurnId = hasOwn(params, 'turnId')
    ? requiredId(params.turnId, 'params.turnId')
    : null;
  const embeddedTurnId = turn && hasOwn(turn, 'id')
    ? requiredId(turn.id, 'params.turn.id')
    : null;
  if (topLevelTurnId !== null && embeddedTurnId !== null
    && topLevelTurnId !== embeddedTurnId) {
    throw new PromptBranchAppServerAttemptError(
      'CODEX_CLASSIFICATION_EVENT_IDENTITY_CONFLICT',
      'Codex 分类通知的顶层 turnId 与内嵌 turn.id 不一致',
      { details: { method, topLevelTurnId, embeddedTurnId } }
    );
  }
  const topLevelItemId = hasOwn(params, 'itemId')
    ? requiredId(params.itemId, 'params.itemId')
    : null;
  const embeddedItemId = item && hasOwn(item, 'id')
    ? requiredId(item.id, 'params.item.id')
    : null;
  if (topLevelItemId !== null && embeddedItemId !== null
    && topLevelItemId !== embeddedItemId) {
    throw new PromptBranchAppServerAttemptError(
      'CODEX_CLASSIFICATION_EVENT_IDENTITY_CONFLICT',
      'Codex 分类通知的顶层 itemId 与内嵌 item.id 不一致',
      { details: { method, topLevelItemId, embeddedItemId } }
    );
  }
  const turnId = topLevelTurnId ?? embeddedTurnId;
  const itemId = topLevelItemId ?? embeddedItemId;

  if (method === 'turn/started' || method === 'turn/completed') {
    if (!turn) {
      throw new PromptBranchAppServerAttemptError(
        'CODEX_CLASSIFICATION_NOTIFICATION_INVALID',
        `Codex App Server 0.150 ${method} 缺少完整 turn`
      );
    }
    return Object.freeze({
      kind: method,
      method,
      threadId: requiredId(threadId, 'threadId'),
      turnId: requiredId(turnId, 'turnId'),
      itemId: null,
      itemType: null,
      item: null,
      turn
    });
  }
  if (method === 'item/started' || method === 'item/completed') {
    if (!item || typeof item.type !== 'string' || item.type.length === 0) {
      throw new PromptBranchAppServerAttemptError(
        'CODEX_CLASSIFICATION_NOTIFICATION_INVALID',
        `Codex App Server 0.150 ${method} 缺少完整 item`
      );
    }
    return Object.freeze({
      kind: method,
      method,
      threadId: requiredId(threadId, 'threadId'),
      turnId: requiredId(turnId, 'turnId'),
      itemId: requiredId(itemId, 'itemId'),
      itemType: item.type,
      item,
      turn: null
    });
  }
  if (SAFE_DELTA_METHOD_TYPES.has(method)
    || TOOL_NOTIFICATION_PREFIXES.some((prefix) => method.startsWith(prefix))) {
    return Object.freeze({
      kind: SAFE_DELTA_METHOD_TYPES.has(method) ? 'safe_item_delta' : 'tool_item_notification',
      method,
      threadId: requiredId(threadId, 'threadId'),
      turnId: requiredId(turnId, 'turnId'),
      itemId: requiredId(itemId, 'itemId'),
      itemType: SAFE_DELTA_METHOD_TYPES.get(method) ?? null,
      item: null,
      turn: null
    });
  }
  return Object.freeze({
    kind: itemId !== null || item !== null ? 'unknown_item_notification' : 'other',
    method,
    threadId,
    turnId,
    itemId,
    itemType: typeof item?.type === 'string' ? item.type : null,
    item,
    turn
  });
};

const attemptFailure = (code, message, options = undefined) => (
  new PromptBranchAppServerAttemptError(code, message, options)
);

const uniqueFinalJson = (completedItems) => {
  const agentMessages = [...completedItems.values()]
    .filter(({ type }) => type === 'agentMessage');
  const explicitFinals = agentMessages.filter(({ item }) => item.phase === 'final_answer');
  const legacyFinals = agentMessages.filter(({ item }) => item.phase === null
    || item.phase === undefined);
  const candidates = [...explicitFinals, ...legacyFinals];
  if (candidates.length !== 1) {
    throw attemptFailure(
      'CODEX_CLASSIFICATION_FINAL_MESSAGE_AMBIGUOUS',
      '分类 turn 必须且只能产生一个可唯一确定的最终 Agent JSON 消息',
      { details: { explicitFinalCount: explicitFinals.length, legacyFinalCount: legacyFinals.length } }
    );
  }
  const text = candidates[0].item.text;
  if (typeof text !== 'string' || !text.trim()) {
    throw attemptFailure(
      'CODEX_CLASSIFICATION_FINAL_MESSAGE_INVALID',
      '分类 turn 的最终 Agent 消息为空'
    );
  }
  try {
    return Object.freeze({
      value: JSON.parse(text.trim()),
      outputItemId: candidates[0].item.id
    });
  } catch (cause) {
    throw attemptFailure(
      'CODEX_CLASSIFICATION_FINAL_JSON_INVALID',
      '分类 turn 没有返回唯一、完整的 JSON 值',
      { cause }
    );
  }
};

const createObserver = ({ client, expectedInput }) => {
  let expectedThreadId = null;
  let expectedTurnId = null;
  let unsubscribe = null;
  let disposed = false;
  let bound = false;
  let terminal = false;
  let failureFlight = null;
  let eventTail = Promise.resolve();
  const buffered = [];
  const startedItems = new Map();
  const completedItems = new Map();
  const turnStartInputItems = new Map();
  const startedInputItems = new Map();
  const completedInputItems = new Map();
  let turnStartedSeen = false;
  let turnStartedItemsLoaded = null;
  let userInputSnapshotCount = 0;
  let resolveTerminal;
  const terminalPromise = new Promise((resolve) => { resolveTerminal = resolve; });

  const resolveOnce = (outcome) => {
    if (terminal) return;
    terminal = true;
    resolveTerminal(outcome);
  };

  const interruptAndFail = async (error) => {
    if (terminal) return failureFlight;
    // Seal the outcome before awaiting the RPC.  An abort racing an item event
    // must never send two interrupts or let a late turn/completed overwrite the
    // fail-closed decision while the exact interrupt is in flight.
    terminal = true;
    failureFlight = (async () => {
      let interruptError = null;
      try {
        const result = await client.interruptTurn(expectedThreadId, expectedTurnId);
        if (!isRecord(result) || Object.keys(result).length !== 0) {
          interruptError = attemptFailure(
            'CODEX_CLASSIFICATION_INTERRUPT_RESULT_INVALID',
            'Codex turn/interrupt 没有返回可证明的成功结果'
          );
        }
      } catch (cause) {
        interruptError = cause;
      }
      if (interruptError) {
        const protectedError = attemptFailure(
          'CODEX_CLASSIFICATION_INTERRUPT_UNCERTAIN',
          '分类 turn/interrupt 失败或结果不确定；保留 claim、observer 与线程等待受保护恢复',
          {
            cause: interruptError,
            details: {
              triggerCode: typeof error?.code === 'string' ? error.code : null,
              interruptCode: typeof interruptError?.code === 'string'
                ? interruptError.code
                : null,
              outcomeUnknown: interruptError?.outcomeUnknown === true
            }
          }
        );
        protectedError.protectedRecovery = true;
        protectedError.interruptError = interruptError;
        protectedError.triggerError = error;
        resolveTerminal(Object.freeze({ ok: false, error: protectedError }));
        return;
      }
      resolveTerminal(Object.freeze({ ok: false, error }));
    })();
    return failureFlight;
  };

  const validateInputSnapshot = (item) => {
    if (item.type === 'hookPrompt') {
      throw attemptFailure(
        'CODEX_CLASSIFICATION_INPUT_EVIDENCE_MISMATCH',
        '分类 turn 出现了调用方未提交的 hookPrompt，实际输入身份无法证明',
        { details: { itemId: item.id, itemType: item.type } }
      );
    }
    if (item.type !== 'userMessage') return;
    if (!Array.isArray(item.content) || !isDeepStrictEqual(item.content, expectedInput)) {
      throw attemptFailure(
        'CODEX_CLASSIFICATION_INPUT_EVIDENCE_MISMATCH',
        '分类 turn 的 userMessage 快照与实际完整托管输入不一致',
        { details: { itemId: item.id } }
      );
    }
  };

  const rememberTurnStartInput = (item) => {
    const itemId = requiredId(item.id, 'turn.items[].id');
    if (turnStartInputItems.has(itemId)) {
      throw attemptFailure(
        'CODEX_CLASSIFICATION_EVENT_IDENTITY_CONFLICT',
        '分类 turn/started 重复列出同一 input itemId',
        { details: { itemId } }
      );
    }
    validateInputSnapshot(item);
    if (item.type === 'userMessage') {
      userInputSnapshotCount += 1;
      if (userInputSnapshotCount !== 1) {
        throw attemptFailure(
          'CODEX_CLASSIFICATION_INPUT_EVIDENCE_AMBIGUOUS',
          '分类 turn/started 不得包含多个完整 userMessage 输入快照',
          { details: { itemId } }
        );
      }
    }
    turnStartInputItems.set(itemId, Object.freeze({
      type: item.type,
      item: safeClone(item, 'turn/start input item')
    }));
  };

  const requireFullTurn = (turn, method) => {
    // Codex App Server 0.150 declares itemsView as optional with a schema
    // default of "full".  A missing field therefore still carries a full
    // items snapshot; explicit non-full values must continue to fail closed.
    if (hasOwn(turn, 'itemsView') && turn.itemsView !== 'full') {
      throw attemptFailure(
        'CODEX_CLASSIFICATION_TURN_ITEMS_NOT_FULL',
        `分类 ${method} 必须返回 itemsView=full 的完整 item 快照`,
        { details: { itemsView: turn.itemsView ?? null } }
      );
    }
  };

  const requireTurnStartedSnapshot = (turn) => {
    // The live 0.150 turn/started notification deliberately starts with an
    // empty, not-yet-loaded item list.  Only that exact shape may defer item
    // evidence to the terminal full snapshot.
    if (turn.itemsView === 'notLoaded' && turn.items.length === 0) return false;
    requireFullTurn(turn, 'turn/started');
    return true;
  };

  const requireTerminalSnapshotView = (turn) => {
    const itemsView = hasOwn(turn, 'itemsView') ? turn.itemsView : 'full';
    if (itemsView !== 'full' && itemsView !== 'summary') {
      throw attemptFailure(
        'CODEX_CLASSIFICATION_TURN_ITEMS_NOT_FULL',
        '分类 turn/completed 必须返回 full 或可绑定 exact lifecycle 的 summary 快照',
        { details: { itemsView: turn.itemsView ?? null } }
      );
    }
    return itemsView;
  };

  const identityConflict = (message, details) => interruptAndFail(attemptFailure(
    'CODEX_CLASSIFICATION_EVENT_IDENTITY_CONFLICT',
    message,
    { details }
  ));

  const handleEvent = async (event) => {
    if (terminal) return;
    if (event.threadId !== null && event.threadId !== expectedThreadId) return;
    if (event.turnId !== null && event.turnId !== expectedTurnId) {
      await identityConflict('同一托管分类线程出现了不属于当前 attempt 的 turn 事件', {
        expectedTurnId,
        observedTurnId: event.turnId,
        method: event.method
      });
      return;
    }
    if (event.kind === 'other') return;
    if (event.kind === 'unknown_item_notification') {
      await identityConflict('分类 turn 出现无法绑定到受支持协议的 item 通知', {
        itemId: event.itemId,
        itemType: event.itemType,
        method: event.method
      });
      return;
    }
    if (event.kind === 'turn/started') {
      if (!Array.isArray(event.turn?.items)) {
        await interruptAndFail(attemptFailure(
          'CODEX_CLASSIFICATION_NOTIFICATION_INVALID',
          'Codex App Server 0.150 turn/started 缺少 item 快照'
        ));
        return;
      }
      if (turnStartedSeen) {
        await identityConflict('分类 attempt 重复收到 turn/started', {
          turnId: event.turnId
        });
        return;
      }
      try {
        turnStartedItemsLoaded = requireTurnStartedSnapshot(event.turn);
      } catch (error) {
        await interruptAndFail(error);
        return;
      }
      turnStartedSeen = true;
      for (const item of event.turn.items) {
        if (!isRecord(item) || typeof item.type !== 'string' || typeof item.id !== 'string') {
          await interruptAndFail(attemptFailure(
            'CODEX_CLASSIFICATION_NOTIFICATION_INVALID',
            'Codex App Server 0.150 turn/started 含无效 item 快照'
          ));
          return;
        }
        if (INPUT_SNAPSHOT_ITEM_TYPES.has(item.type)) {
          try {
            rememberTurnStartInput(item);
          } catch (error) {
            await interruptAndFail(error);
            return;
          }
          continue;
        }
        if (TOOL_ITEM_TYPES.has(item.type)) {
          await interruptAndFail(attemptFailure(
            'CODEX_CLASSIFICATION_TOOL_VIOLATION',
            `分类 turn/start 快照已出现禁止的 ${item.type}`,
            {
              retryableToolViolation: true,
              details: { itemId: item.id, itemType: item.type }
            }
          ));
          return;
        }
        await interruptAndFail(attemptFailure(
          'CODEX_CLASSIFICATION_EVENT_IDENTITY_CONFLICT',
          `分类 turn/start 快照提前出现未经过 exact item/start 的 ${item.type}`,
          { details: { itemId: item.id, itemType: item.type } }
        ));
        return;
      }
      return;
    }
    if (event.kind === 'tool_item_notification') {
      await interruptAndFail(attemptFailure(
        'CODEX_CLASSIFICATION_TOOL_VIOLATION',
        `分类 Agent 触发了禁止的工具通知：${event.method}`,
        {
          retryableToolViolation: true,
          details: { method: event.method, itemId: event.itemId }
        }
      ));
      return;
    }
    if (event.kind === 'safe_item_delta') {
      const started = startedItems.get(event.itemId);
      if (!started || started.type !== event.itemType) {
        await identityConflict('分类 item delta 无法绑定到 exact item/start 身份', {
          itemId: event.itemId,
          method: event.method,
          expectedType: event.itemType,
          observedType: started?.type ?? null
        });
      }
      return;
    }
    if (event.kind === 'item/started') {
      if (INPUT_SNAPSHOT_ITEM_TYPES.has(event.itemType)) {
        if (startedInputItems.has(event.itemId) || completedInputItems.has(event.itemId)
          || startedItems.has(event.itemId) || completedItems.has(event.itemId)) {
          await identityConflict('分类 input itemId 在同一 turn 中重复开始或与输出冲突', {
            itemId: event.itemId,
            itemType: event.itemType
          });
          return;
        }
        const snapshot = turnStartInputItems.get(event.itemId);
        if (snapshot) {
          if (snapshot.type !== event.itemType
            || !isDeepStrictEqual(snapshot.item, event.item)) {
            await identityConflict('分类 input item/start 与已有完整输入快照不一致', {
              itemId: event.itemId,
              itemType: event.itemType,
              snapshotType: snapshot.type
            });
            return;
          }
        } else {
          try {
            rememberTurnStartInput(event.item);
          } catch (error) {
            await interruptAndFail(error);
            return;
          }
        }
        startedInputItems.set(event.itemId, Object.freeze({
          type: event.itemType,
          item: safeClone(event.item, 'input item/start')
        }));
        return;
      }
      if (startedItems.has(event.itemId) || completedItems.has(event.itemId)) {
        await identityConflict('分类 itemId 在同一 turn 中重复开始', {
          itemId: event.itemId,
          itemType: event.itemType
        });
        return;
      }
      if (TOOL_ITEM_TYPES.has(event.itemType)) {
        startedItems.set(event.itemId, Object.freeze({
          type: event.itemType,
          item: safeClone(event.item, 'tool item/start')
        }));
        await interruptAndFail(attemptFailure(
          'CODEX_CLASSIFICATION_TOOL_VIOLATION',
          `分类 Agent 尝试调用禁止的 ${event.itemType}`,
          {
            retryableToolViolation: true,
            details: { itemId: event.itemId, itemType: event.itemType }
          }
        ));
        return;
      }
      if (!SAFE_ITEM_TYPES.has(event.itemType)) {
        await interruptAndFail(attemptFailure(
          'CODEX_CLASSIFICATION_UNKNOWN_ITEM_KIND',
          `分类 turn 出现未允许的 item kind：${event.itemType}`,
          { details: { itemId: event.itemId, itemType: event.itemType } }
        ));
        return;
      }
      startedItems.set(event.itemId, Object.freeze({
        type: event.itemType,
        item: safeClone(event.item, 'safe item/start')
      }));
      return;
    }
    if (event.kind === 'item/completed') {
      if (INPUT_SNAPSHOT_ITEM_TYPES.has(event.itemType)) {
        const startedInput = startedInputItems.get(event.itemId);
        if (!startedInput || completedInputItems.has(event.itemId)
          || startedInput.type !== event.itemType
          || !isDeepStrictEqual(startedInput.item, event.item)) {
          await identityConflict('分类 input item/completed 无法绑定到唯一 exact item/start 身份', {
            itemId: event.itemId,
            startedType: startedInput?.type ?? null,
            completedType: event.itemType
          });
          return;
        }
        completedInputItems.set(event.itemId, Object.freeze({
          type: event.itemType,
          item: safeClone(event.item, 'input item/completed')
        }));
        return;
      }
      const started = startedItems.get(event.itemId);
      if (!started || completedItems.has(event.itemId)
        || started.type !== event.itemType) {
        await identityConflict('分类 item/completed 无法绑定到唯一 exact item/start 身份', {
          itemId: event.itemId,
          startedType: started?.type ?? null,
          completedType: event.itemType
        });
        return;
      }
      if (!SAFE_ITEM_TYPES.has(event.itemType)) {
        await interruptAndFail(attemptFailure(
          TOOL_ITEM_TYPES.has(event.itemType)
            ? 'CODEX_CLASSIFICATION_TOOL_VIOLATION'
            : 'CODEX_CLASSIFICATION_UNKNOWN_ITEM_KIND',
          `分类 turn 完成了未允许的 item kind：${event.itemType}`,
          {
            retryableToolViolation: TOOL_ITEM_TYPES.has(event.itemType),
            details: { itemId: event.itemId, itemType: event.itemType }
          }
        ));
        return;
      }
      completedItems.set(event.itemId, Object.freeze({
        type: event.itemType,
        item: safeClone(event.item, 'safe item/completed')
      }));
      return;
    }
    if (event.kind === 'turn/completed') {
      if (!event.turn || !Array.isArray(event.turn.items)
        || typeof event.turn.status !== 'string') {
        await interruptAndFail(attemptFailure(
          'CODEX_CLASSIFICATION_NOTIFICATION_INVALID',
          'Codex App Server 0.150 turn/completed 缺少完整 turn'
        ));
        return;
      }
      if (!turnStartedSeen) {
        await identityConflict('分类 turn/completed 缺少对应的 exact turn/started', {
          turnId: event.turnId
        });
        return;
      }
      if (event.turn.status !== 'completed') {
        resolveOnce(Object.freeze({
          ok: false,
          error: attemptFailure(
            'CODEX_CLASSIFICATION_TURN_NOT_COMPLETED',
            `分类 turn 以 ${event.turn.status} 结束`,
            { details: { status: event.turn.status, error: event.turn.error ?? null } }
          )
        }));
        return;
      }
      let terminalItemsView;
      try {
        terminalItemsView = requireTerminalSnapshotView(event.turn);
      } catch (error) {
        resolveOnce(Object.freeze({ ok: false, error }));
        return;
      }
      const completedTurnFailure = (error) => resolveOnce(Object.freeze({ ok: false, error }));
      const completedTurnIdentityConflict = (message, details) => completedTurnFailure(
        attemptFailure('CODEX_CLASSIFICATION_EVENT_IDENTITY_CONFLICT', message, { details })
      );
      if (startedItems.size !== completedItems.size
        || [...startedItems.keys()].some((itemId) => !completedItems.has(itemId))) {
        completedTurnIdentityConflict('分类 turn/completed 到达时仍有 started item 未完成', {
          startedItemCount: startedItems.size,
          completedItemCount: completedItems.size,
          incompleteItemIds: [...startedItems.keys()].filter((itemId) => (
            !completedItems.has(itemId)
          ))
        });
        return;
      }
      if (startedInputItems.size !== completedInputItems.size
        || [...startedInputItems.keys()].some((itemId) => !completedInputItems.has(itemId))) {
        completedTurnIdentityConflict('分类 turn/completed 到达时仍有 input item 未完成', {
          startedInputItemCount: startedInputItems.size,
          completedInputItemCount: completedInputItems.size,
          incompleteItemIds: [...startedInputItems.keys()].filter((itemId) => (
            !completedInputItems.has(itemId)
          ))
        });
        return;
      }
      const allTurnItemIds = new Set();
      const turnItemIds = new Set();
      const inputTurnItemIds = new Set();
      for (const item of event.turn.items) {
        if (!isRecord(item) || typeof item.id !== 'string' || typeof item.type !== 'string') {
          completedTurnFailure(attemptFailure(
            'CODEX_CLASSIFICATION_NOTIFICATION_INVALID',
            '分类 turn/completed.items 含无效 item'
          ));
          return;
        }
        let turnItemId;
        try {
          turnItemId = requiredId(item.id, 'turn.items[].id');
        } catch (error) {
          completedTurnFailure(error);
          return;
        }
        if (allTurnItemIds.has(turnItemId)) {
          completedTurnIdentityConflict('分类 turn/completed 重复列出同一 itemId', {
            itemId: turnItemId
          });
          return;
        }
        allTurnItemIds.add(turnItemId);
        if (INPUT_SNAPSHOT_ITEM_TYPES.has(item.type)) {
          if (terminalItemsView === 'summary') {
            completedTurnIdentityConflict('分类 summary 终态不得混入无法作为 claim 身份的输入展示别名', {
              itemId: turnItemId,
              itemType: item.type
            });
            return;
          }
          inputTurnItemIds.add(turnItemId);
          if (turnStartedItemsLoaded === false) {
            const observedInput = turnStartInputItems.get(turnItemId);
            if (observedInput) {
              if (observedInput.type !== item.type
                || !isDeepStrictEqual(observedInput.item, item)) {
                completedTurnIdentityConflict('分类 turn/completed 的 input 快照与 exact input item 证据不一致', {
                  itemId: turnItemId,
                  turnItemType: item.type,
                  observedItemType: observedInput.type
                });
                return;
              }
            } else {
              try {
                rememberTurnStartInput(item);
              } catch (error) {
                completedTurnFailure(error);
                return;
              }
            }
            continue;
          }
          const startedInput = turnStartInputItems.get(turnItemId);
          if (!startedInput || startedInput.type !== item.type
            || !isDeepStrictEqual(startedInput.item, item)) {
            completedTurnIdentityConflict('分类 turn/completed 的 input 快照与 turn/started 不一致', {
              itemId: turnItemId,
              turnItemType: item.type,
              startedItemType: startedInput?.type ?? null
            });
            return;
          }
          continue;
        }
        turnItemIds.add(turnItemId);
        const completed = completedItems.get(turnItemId);
        if (!completed || completed.type !== item.type
          || !isDeepStrictEqual(completed.item, item)) {
          completedTurnIdentityConflict('分类 turn/completed 与 exact item/completed 证据不一致', {
            itemId: turnItemId,
            turnItemType: item.type,
            completedItemType: completed?.type ?? null
          });
          return;
        }
      }
      if (terminalItemsView === 'full' && turnItemIds.size !== completedItems.size) {
        completedTurnIdentityConflict('分类 full 终态未覆盖全部 exact item/completed 证据', {
          turnItemCount: turnItemIds.size,
          completedItemCount: completedItems.size
        });
        return;
      }
      if (terminalItemsView === 'full'
        && inputTurnItemIds.size !== turnStartInputItems.size) {
        completedTurnIdentityConflict('分类 full 终态未覆盖完整 input 快照证据', {
          turnInputItemCount: inputTurnItemIds.size,
          startedInputItemCount: turnStartInputItems.size
        });
        return;
      }
      if (terminalItemsView === 'summary'
        && (startedInputItems.size !== 1 || completedInputItems.size !== 1
          || userInputSnapshotCount !== 1 || turnStartInputItems.size !== 1)) {
        completedTurnIdentityConflict('分类 summary 终态缺少唯一、完整的 exact userMessage lifecycle', {
          startedInputItemCount: startedInputItems.size,
          completedInputItemCount: completedInputItems.size,
          userInputSnapshotCount,
          inputSnapshotCount: turnStartInputItems.size
        });
        return;
      }
      let finalOutput;
      try {
        finalOutput = uniqueFinalJson(completedItems);
      } catch (error) {
        resolveOnce(Object.freeze({ ok: false, error }));
        return;
      }
      if (terminalItemsView === 'summary'
        && !turnItemIds.has(finalOutput.outputItemId)) {
        completedTurnIdentityConflict('分类 summary 终态没有绑定唯一最终 JSON 的 exact itemId', {
          outputItemId: finalOutput.outputItemId,
          summaryItemIds: [...turnItemIds]
        });
        return;
      }
      if (hasOwn(event.turn, 'outputItemId')) {
        let declaredOutputItemId;
        try {
          declaredOutputItemId = requiredId(event.turn.outputItemId, 'turn.outputItemId');
        } catch (error) {
          completedTurnFailure(error);
          return;
        }
        if (declaredOutputItemId !== finalOutput.outputItemId) {
          completedTurnIdentityConflict('分类 turn.outputItemId 与唯一最终 JSON item 不一致', {
            declaredOutputItemId,
            observedOutputItemId: finalOutput.outputItemId
          });
          return;
        }
      }
      resolveOnce(Object.freeze({
        ok: true,
        value: finalOutput.value,
        outputItemId: finalOutput.outputItemId,
        evidence: Object.freeze({
          threadId: expectedThreadId,
          turnId: expectedTurnId,
          outputItemId: finalOutput.outputItemId,
          itemIds: Object.freeze([...completedItems.keys()])
        })
      }));
    }
  };

  const enqueue = (event) => {
    eventTail = eventTail.then(() => handleEvent(event)).catch((cause) => (
      interruptAndFail(cause instanceof PromptBranchAppServerAttemptError
        ? cause
        : attemptFailure(
          'CODEX_CLASSIFICATION_NOTIFICATION_HANDLER_FAILED',
          '分类通知处理器未能完成 fail-closed 解析',
          { cause }
        ))
    ));
    return eventTail;
  };

  const beforeTurnStart = async ({ threadId }) => {
    if (expectedThreadId !== null || disposed) {
      throw new PromptBranchAppServerAttemptError(
        'CODEX_CLASSIFICATION_OBSERVER_REUSED',
        '一个分类 observer 只能绑定一个新托管线程'
      );
    }
    expectedThreadId = requiredId(threadId, 'threadId');
    unsubscribe = client.subscribeNotifications({ threadId: expectedThreadId }, async (notification) => {
      let event;
      try {
        event = parseCodexAppServerV0150ClassificationNotification(notification);
      } catch (error) {
        if (bound) {
          await interruptAndFail(error);
        } else {
          buffered.push(Object.freeze({ parserError: error }));
        }
        return;
      }
      if (!bound) buffered.push(event);
      else await enqueue(event);
    });
    if (typeof unsubscribe !== 'function') {
      throw new PromptBranchAppServerAttemptError(
        'CODEX_CLASSIFICATION_SUBSCRIPTION_INVALID',
        'Codex App Server 通知订阅没有返回 disposer'
      );
    }
    return async () => {
      if (disposed) return false;
      disposed = true;
      return unsubscribe();
    };
  };

  const bindTurn = async (turnId) => {
    if (!expectedThreadId || bound) {
      throw new PromptBranchAppServerAttemptError(
        'CODEX_CLASSIFICATION_TURN_BIND_INVALID',
        '分类 observer 无法重复绑定 turn'
      );
    }
    expectedTurnId = requiredId(turnId, 'turnId');
    bound = true;
    for (const event of buffered.splice(0)) {
      if (event.parserError) await interruptAndFail(event.parserError);
      else await enqueue(event);
      if (terminal) break;
    }
    await eventTail;
  };

  const waitForTerminal = async ({ signal = null } = {}) => {
    if (!bound) throw new TypeError('classification observer turn is not bound');
    const abortError = () => (
      signal?.reason instanceof PromptBranchAppServerAttemptError
        ? signal.reason
        : attemptFailure(
          'CODEX_CLASSIFICATION_ABORTED',
          '提示词分支分类已取消',
          { cause: signal?.reason ?? null }
        )
    );
    if (!signal) return terminalPromise;
    if (signal.aborted) {
      await interruptAndFail(abortError());
      return terminalPromise;
    }
    let removeAbort = null;
    const aborted = new Promise((resolve) => {
      const listener = () => resolve(interruptAndFail(abortError()));
      signal.addEventListener('abort', listener, { once: true });
      removeAbort = () => signal.removeEventListener('abort', listener);
    });
    try {
      await Promise.race([terminalPromise, aborted]);
      return terminalPromise;
    } finally {
      removeAbort?.();
    }
  };

  return Object.freeze({ beforeTurnStart, bindTurn, waitForTerminal });
};

const validateAttemptInputs = ({
  client,
  managedCwd,
  attemptLedger,
  threadStartCoordinator,
  pinAdapter,
  attemptIdentity,
  activeName,
  completedName,
  failedName,
  input,
  outputSchema,
  validateAndSave,
  settleAttempt,
  signal
}) => {
  if (!isRecord(client) || ![
    'startThread', 'setThreadName', 'startTurn', 'interruptTurn', 'archiveThread',
    'unarchiveThread', 'listThreads', 'subscribeNotifications'
  ].every((method) => typeof client[method] === 'function')) {
    throw new TypeError('client must be one initialized Codex App Server client');
  }
  if (typeof managedCwd !== 'string' || !isAbsolute(managedCwd)
    || !isRecord(attemptLedger) || !isRecord(attemptIdentity)
    || !isRecord(threadStartCoordinator) || !isRecord(pinAdapter)
    || typeof pinAdapter.supported !== 'boolean'
    || (pinAdapter.supported === true && typeof pinAdapter.setPinned !== 'function')
    || ![activeName, completedName, failedName].every((value) => typeof value === 'string' && value)
    || !Array.isArray(input) || input.length === 0 || !isRecord(outputSchema)
    || typeof validateAndSave !== 'function' || typeof settleAttempt !== 'function'
    || !isAbortSignalLike(signal)) {
    if (!isRecord(pinAdapter) || typeof pinAdapter.supported !== 'boolean'
      || (pinAdapter.supported === true && typeof pinAdapter.setPinned !== 'function')) {
      throw new ManagedCodexThreadLifecycleError(
        'CODEX_THREAD_PIN_ADAPTER_INVALID',
        '分类 App Server runner 的线程置顶适配器合同无效'
      );
    }
    throw new TypeError('classification App Server attempt dependencies are invalid');
  }
};

const requireSettlementProof = (settlement, { businessCommitted, outcome }) => {
  if (!isRecord(settlement) || settlement.capacityReleased !== true
    || (businessCommitted !== true && settlement.businessCommitted !== true)) {
    throw new PromptBranchAppServerAttemptError(
      'CODEX_CLASSIFICATION_SETTLEMENT_PROOF_REQUIRED',
      '分类 attempt 只有在业务终态落库且调用容量释放后才能归档',
      {
        details: {
          outcome,
          businessCommitted,
          settlementBusinessCommitted: settlement?.businessCommitted ?? null,
          capacityReleased: settlement?.capacityReleased ?? null
        }
      }
    );
  }
  return Object.freeze({
    businessCommitted: true,
    capacityReleased: true
  });
};

const annotateAttemptError = (error, values) => {
  if (error !== null && (typeof error === 'object' || typeof error === 'function')) {
    for (const [key, value] of Object.entries(values)) {
      try {
        error[key] = value;
      } catch {
        // The original error remains authoritative even if a foreign frozen
        // error object cannot carry recovery hints.
      }
    }
  }
  return error;
};

const DETERMINISTIC_PRE_DISPATCH_CODES = new Set([
  'CODEX_MANAGED_THREAD_PROTECTION_FAILED',
  'CODEX_MANAGED_THREAD_NAME_FAILED',
  'CODEX_INVOCATION_REGISTRATION_FAILED',
  'CODEX_BEFORE_TURN_START_FAILED',
  'CODEX_MANAGED_TURN_START_REJECTED',
  'CODEX_THREAD_LIST_FAILED',
  'CODEX_MANAGED_THREAD_LIFECYCLE_POISONED'
]);

const isDeterministicPreDispatchFailure = (error) => (
  error?.protectedRecovery !== true
  && (DETERMINISTIC_PRE_DISPATCH_CODES.has(error?.code)
    || (error?.method === 'thread/start' && error?.outcomeUnknown === false))
);

export const runPromptBranchAppServerAttempt = async (options) => {
  validateAttemptInputs(options);
  const {
    client,
    managedCwd,
    attemptLedger,
    threadStartCoordinator,
    pinAdapter,
    attemptIdentity,
    activeName,
    completedName,
    failedName,
    input,
    outputSchema,
    validateAndSave,
    settleAttempt,
    model = null,
    effort = null,
    signal = null
  } = options;
  const expectedInput = prependManagedCodexWarning(input);
  const observer = createObserver({ client, expectedInput });
  const lifecycle = createManagedCodexThreadLifecycle({
    client,
    managedCwd,
    attemptLedger,
    threadStartCoordinator,
    pinAdapter,
    beforeTurnStart: observer.beforeTurnStart
  });
  let invocation = null;
  let observersDisposed = false;
  let businessSaved = false;
  const disposeObservers = async () => {
    if (!invocation || observersDisposed) return;
    await invocation.disposeTurnObservers();
    observersDisposed = true;
  };

  try {
    invocation = await lifecycle.startInvocation({
      attemptIdentity,
      activeName,
      input,
      turnOptions: {
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        outputSchema
      }
    });
    await observer.bindTurn(invocation.turnId);
    const observed = await observer.waitForTerminal({ signal });
    if (!observed.ok) throw observed.error;
    const saved = await validateAndSave(observed.value, observed.evidence);
    businessSaved = true;
    await disposeObservers();
    const proof = requireSettlementProof(await settleAttempt(Object.freeze({
      attemptIdentity: safeClone(attemptIdentity, 'attemptIdentity'),
      outcome: 'completed',
      threadId: invocation.threadId,
      turnId: invocation.turnId,
      evidence: observed.evidence,
      businessCommitted: true,
      result: safeClone(saved, 'saved classification result')
    })), { businessCommitted: true, outcome: 'completed' });
    const finalized = await lifecycle.finalizeInvocation({
      threadId: invocation.threadId,
      terminalName: completedName,
      ...proof
    });
    if (!finalized.cleanupComplete) {
      throw new PromptBranchAppServerAttemptError(
        'CODEX_CLASSIFICATION_THREAD_CLEANUP_FAILED',
        '分类结果已保存，但托管线程未能完成安全归档',
        { details: { cleanupErrors: finalized.cleanupErrors } }
      );
    }
    return Object.freeze({
      saved,
      evidence: observed.evidence,
      outputItemId: observed.outputItemId,
      threadId: invocation.threadId,
      turnId: invocation.turnId,
      pinWarning: invocation.pinWarning,
      pinWarnings: finalized.pinWarnings
    });
  } catch (error) {
    if (!invocation) {
      // A turn/start uncertainty owns a live observer and exact reconciliation
      // state.  Propagate the lifecycle error unchanged so recovery can retain
      // its disposer; never turn it into a blind new-thread retry.
      if (isDeterministicPreDispatchFailure(error)) {
        throw annotateAttemptError(error, { deterministicPreDispatch: true });
      }
      throw annotateAttemptError(error, {
        protectedRecovery: true,
        attemptIdentity: safeClone(attemptIdentity, 'attemptIdentity')
      });
    }
    if (error?.protectedRecovery === true) {
      throw annotateAttemptError(error, {
        attemptIdentity: safeClone(attemptIdentity, 'attemptIdentity'),
        threadId: invocation.threadId,
        turnId: invocation.turnId,
        disposeManagedThreadProtection: invocation.disposeManagedThreadProtection,
        disposeTurnObservers: invocation.disposeTurnObservers
      });
    }
    // A saved page/reference result is already the authoritative business
    // terminal state.  If its capacity proof or managed-thread cleanup fails,
    // recovery must continue that exact attempt instead of rewriting it as a
    // second failure settlement.
    if (businessSaved) {
      throw annotateAttemptError(error, {
        classificationBusinessCommitted: true,
        attemptIdentity: safeClone(attemptIdentity, 'attemptIdentity'),
        threadId: invocation.threadId,
        turnId: invocation.turnId,
        disposeManagedThreadProtection: invocation.disposeManagedThreadProtection,
        disposeTurnObservers: invocation.disposeTurnObservers
      });
    }
    await disposeObservers().catch(() => {});
    let settlement;
    let failureSettled = false;
    try {
      settlement = await settleAttempt(Object.freeze({
        attemptIdentity: safeClone(attemptIdentity, 'attemptIdentity'),
        outcome: 'classification_failed',
        threadId: invocation.threadId,
        turnId: invocation.turnId,
        businessCommitted: false,
        error
      }));
      const proof = requireSettlementProof(settlement, {
        businessCommitted: false,
        outcome: 'classification_failed'
      });
      failureSettled = true;
      const finalized = await lifecycle.finalizeInvocation({
        threadId: invocation.threadId,
        terminalName: failedName,
        ...proof
      });
      if (!finalized.cleanupComplete) {
        throw new PromptBranchAppServerAttemptError(
          'CODEX_CLASSIFICATION_THREAD_CLEANUP_FAILED',
          '分类失败终态已登记，但托管线程未能完成安全归档',
          { details: { cleanupErrors: finalized.cleanupErrors } }
        );
      }
    } catch (cleanupError) {
      if (cleanupError === error) throw error;
      const settlementError = new PromptBranchAppServerAttemptError(
        'CODEX_CLASSIFICATION_FAILURE_SETTLEMENT_FAILED',
        '分类 attempt 失败后无法完成容量释放与线程收尾证明',
        { cause: cleanupError, details: { originalCode: error?.code ?? null } }
      );
      settlementError.protectedRecovery = true;
      settlementError.classificationSettlementComplete = failureSettled;
      settlementError.attemptIdentity = safeClone(attemptIdentity, 'attemptIdentity');
      settlementError.threadId = invocation.threadId;
      settlementError.turnId = invocation.turnId;
      settlementError.disposeManagedThreadProtection =
        invocation.disposeManagedThreadProtection;
      settlementError.disposeTurnObservers = invocation.disposeTurnObservers;
      throw settlementError;
    }
    throw annotateAttemptError(error, {
      classificationSettlementComplete: true,
      attemptIdentity: safeClone(attemptIdentity, 'attemptIdentity'),
      threadId: invocation.threadId,
      turnId: invocation.turnId
    });
  }
};
