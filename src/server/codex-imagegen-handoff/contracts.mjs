import { isAbsolute, posix, win32 } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import {
  classificationFailuresAreValid,
  imageQueueScopeIsValid,
  makeImageQueueClassificationBindingFingerprint
} from '../../../engine/scripts/lib/image_queue_item_builder.mjs';
import { MAX_IMAGE_ATTEMPTS, matchesAssetId } from '../../../engine/scripts/lib/pipeline_runtime.mjs';
import { makeImagegenOrchestratorHandoffText } from '../imagegen-orchestrator-ticket.mjs';
import {
  inspectImageQueueAssetSource
} from './queue-source-contracts.mjs';

export { validPendingExternalAssetRegistration } from './queue-source-contracts.mjs';

export const CODEX_IMAGEGEN_HANDOFF_SUMMARY_VERSION = 3;
export const MAX_STATE_BYTES = 64 * 1024 * 1024;
export const MAX_LOCK_BYTES = 128 * 1024;

const QUEUE_VERSION = 5;
const PRESET_VERSION = 7;
const PROGRESS_VERSION = 3;
const LOCK_PROTOCOL_VERSION = 2;
const MAX_QUEUE_ITEMS = 100_000;
const MAX_TEXT_FIELD = 1024 * 1024;
const SHEET_ORDER = Object.freeze(['角色', '生物', '群演', '场景', '道具']);
const SHEET_SET = new Set(SHEET_ORDER);
const STYLE_SET = new Set(['anime', 'cg', 'live-action']);
const MAX_GENERATION_LIMIT = 100_000;
const validGenerationLimit = (value) => Number.isSafeInteger(value)
  && value >= 0 && value <= MAX_GENERATION_LIMIT;
const REFERENCE_MODES = new Set(['style', 'visual_consistency', 'custom']);
const PROGRESS_STATUSES = new Set(['generating', 'completed', 'failed', 'classification_failed']);
const PROGRESS_BACKENDS = new Set(['builtin', 'api']);
const TRANSITIONS = new Set(['claim_pending', 'pause_pending']);
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const RUN_ID_PATTERN = /^builtin-run-[a-f0-9]{32}$/u;

const REASON_MESSAGES = Object.freeze({
  READY: '项目已具备交给 Codex 执行单项内置出图的基本状态',
  QUEUE_TERMINAL: '当前批次已无待处理资产；已完成项和已终止失败项不会自动重跑',
  GENERATION_LIMIT_REACHED: '当前批次已达到出图数量上限；重新保存批次配置后才能继续领取',
  QUEUE_CANCELLED: '当前队列已由用户取消；已生成图片和历史进度均已保留，重新建立队列后才能继续',
  CACHE_NOT_READY: '项目 Cache 尚未建立',
  QUEUE_NOT_BUILT: '项目出图队列尚未建立',
  QUEUE_EMPTY: '项目出图队列没有可检查的资产项',
  QUEUE_PREPARATION_REQUIRED: '旧版队列需要由任务 Supervisor 自动重新建立',
  QUEUE_MODE_UNSUPPORTED: '当前队列不是普通资产生成队列',
  PRESET_NOT_CONFIGURED: '内置提示词批次尚未确认',
  BATCH_NOT_ATTACHED: '当前队列尚未装填内置提示词批次',
  BATCH_OUT_OF_SYNC: '内置提示词预设与当前队列不一致',
  NO_SELECTED_ITEMS: '当前批次没有勾选任何队列资产类别',
  PROGRESS_NOT_READY: '当前队列的出图进度尚未建立',
  RECOVERY_REQUIRED: '项目存在未完成的状态事务，必须先按正式流程恢复',
  USER_PAUSED: '内置出图已由用户暂停；系统不会自动派发，继续任务后才会恢复',
  HANDOFF_PENDING: '正在等待 Codex 任务接管；超过接管窗口后系统会自动撤销旧派发并重试',
  PIPELINE_ACTIVE: '项目流水线当前已有活动任务',
  BUILTIN_ACTIVE: '项目当前已有内置出图任务',
  API_ACTIVE: '项目当前已有 API 出图任务',
  MULTIPLE_ACTIVE: '项目当前存在多个活动出图状态',
  ACTIVE_STATE_UNOWNED: '检测到无主的内置出图 claim；系统已停止自动重新派发，请由用户确认后继续'
});

export class CodexImagegenHandoffError extends Error {
  constructor(code, message, { status = 409, cause = null } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'CodexImagegenHandoffError';
    this.code = code;
    this.status = status;
  }
}

export const fail = (code, message, options) => {
  throw new CodexImagegenHandoffError(code, message, options);
};

export const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const cleanText = (value) => typeof value === 'string' ? value.trim() : '';
const exactKeys = (value, expected) => isObject(value)
  && Object.keys(value).sort().join('\0') === [...expected].sort().join('\0');

const isSafeRelativePath = (value, { prefix = null } = {}) => {
  if (typeof value !== 'string' || !value || value.length > 4096) return false;
  if (/\u0000|[\r\n]/u.test(value) || isAbsolute(value) || win32.isAbsolute(value) || posix.isAbsolute(value)) return false;
  const parts = value.split(/[\\/]/u);
  if (parts.some((part) => !part || part === '.' || part === '..')) return false;
  if (!prefix) return true;
  const prefixParts = prefix.split('/');
  return prefixParts.every((part, index) => {
    const current = parts[index] || '';
    return process.platform === 'win32'
      ? current.toLocaleLowerCase('en-US') === part.toLocaleLowerCase('en-US')
      : current === part;
  });
};

export const validateQueue = (queue) => {
  const {
    assetRegistration,
    assetTableSource,
    usesCurrentFormalAssets,
    usesSelectedAssetTable,
    valid: validAssetSource
  } = inspectImageQueueAssetSource(queue);
  if (
    ![4, QUEUE_VERSION].includes(queue.version)
    || !validAssetSource
    || !Number.isFinite(Date.parse(queue.builtAt))
    || !SHA256_PATTERN.test(cleanText(queue.routingFingerprint))
    || !Array.isArray(queue.items)
    || queue.items.length > MAX_QUEUE_ITEMS
  ) {
    fail('STATE_INVALID', '出图队列结构无效');
  }
  const operation = cleanText(queue.operation) || 'generate';
  const keys = new Set();
  const itemsByKey = new Map();
  for (const item of queue.items) {
    if (
      !isObject(item)
      || !cleanText(item.key)
      || cleanText(item.key).length > 512
      || !SHEET_SET.has(item.sheetName)
      || !cleanText(item.assetId)
      || !matchesAssetId(item.sheetName, cleanText(item.assetId), {
        externalAssetSource: usesCurrentFormalAssets || usesSelectedAssetTable
      })
      || typeof item.assetName !== 'string'
      || typeof item.productionNotes !== 'string'
      || item.productionNotes.length > MAX_TEXT_FIELD
      || typeof item.prompt !== 'string'
      || item.prompt.length > MAX_TEXT_FIELD
      || !isSafeRelativePath(item.outputPath, { prefix: '输出/资产图' })
      || !SHA256_PATTERN.test(cleanText(item.assetFingerprint))
      || !SHA256_PATTERN.test(cleanText(item.assetInputFingerprint))
      || !SHA256_PATTERN.test(cleanText(item.inputFingerprint))
      || keys.has(item.key)
    ) {
      fail('STATE_INVALID', '出图队列包含无效或重复的资产项');
    }
    keys.add(item.key);
    itemsByKey.set(item.key, item);
  }
  if (assetTableSource && queue.items.length !== assetTableSource.assetCount) {
    fail('STATE_INVALID', '资产表来源数量与出图队列不一致');
  }
  const scopedQueue = operation === 'generate' && isObject(queue.builtinPromptBatch);
  if (scopedQueue) {
    const scope = queue.version === QUEUE_VERSION ? queue.activeScope : queue.preparationScope;
    const expectedVersion = queue.version === QUEUE_VERSION ? 2 : 1;
    const candidateSnapshot = queue.candidateSnapshot;
    if ((queue.version === QUEUE_VERSION && Object.hasOwn(queue, 'preparationScope'))
      || (queue.version === 4 && Object.hasOwn(queue, 'activeScope'))
      || !exactKeys(candidateSnapshot, [
        'version', 'runId', 'batchFingerprint', 'candidateFingerprint'
      ])
      || candidateSnapshot.version !== 1
      || !RUN_ID_PATTERN.test(candidateSnapshot.runId)
      || !SHA256_PATTERN.test(cleanText(candidateSnapshot.batchFingerprint))
      || candidateSnapshot.candidateFingerprint !== scope?.candidateFingerprint
      || !imageQueueScopeIsValid(scope, {
        expectedVersion,
        batchConfirmedAt: queue.builtinPromptBatch.confirmedAt,
        items: queue.items,
        enabledSheets: queue.builtinPromptBatch.enabledSheets,
      })) {
      fail('STATE_INVALID', '出图队列当前批次作用域无效');
    }
    const scopeKeys = new Set(scope.itemKeys);
    const classificationFailures = queue.classificationFailures ?? [];
    if (!classificationFailuresAreValid(classificationFailures, {
      scopeItemKeys: scope.itemKeys
    })) {
      fail('STATE_INVALID', '出图队列的分类失败结果未严格绑定当前作用域');
    }
    const classificationFailedKeys = new Set(
      classificationFailures.map(({ key }) => key)
    );
    const batchCandidateKeys = new Set(queue.items
      .filter((item) => queue.builtinPromptBatch.enabledSheets.includes(item.sheetName))
      .map((item) => item.key));
    if (queue.version === QUEUE_VERSION) {
      const matching = queue.conditionMatching;
      const legacyMatching = exactKeys(matching, [
        'version', 'owner', 'catalogFingerprint', 'conditionRegistryFingerprint'
      ]) && matching.version === 2;
      const scopedFailureMatching = exactKeys(matching, [
        'version', 'owner', 'catalogFingerprint', 'conditionRegistryFingerprint',
        'bindingFingerprint'
      ])
        && matching.version === 3
        && matching.bindingFingerprint === makeImageQueueClassificationBindingFingerprint({
          candidateSnapshot,
          activeScope: scope
        });
      if ((!legacyMatching && !scopedFailureMatching)
        || matching.owner !== 'screenplay-pipeline'
        || (legacyMatching && classificationFailures.length > 0)) {
        fail('STATE_INVALID', '出图队列的提示词分支匹配阶段或窗口绑定无效');
      }
      for (const item of queue.items) {
        if (!scopeKeys.has(item.key)) continue;
        const classificationFailed = classificationFailedKeys.has(item.key);
        const assigned = Object.hasOwn(item, 'selectedConditionModuleIds')
          && Array.isArray(item.selectedConditionModuleIds)
          && new Set(item.selectedConditionModuleIds).size === item.selectedConditionModuleIds.length
          && item.selectedConditionModuleIds.every((id) => cleanText(id));
        const request = item.builtinRequest;
        const validRequest = (
          !exactKeys(request, ['version', 'prompt', 'promptFingerprint', 'referenceSnapshots'])
          ? false
          : request.version === 1
            && typeof request.prompt === 'string'
            && request.prompt.length > 0
            && request.prompt.length <= MAX_TEXT_FIELD
            && SHA256_PATTERN.test(cleanText(request.promptFingerprint))
            && Array.isArray(request.referenceSnapshots)
            && request.referenceSnapshots.length <= 16
        );
        if (assigned === classificationFailed
          || (!classificationFailed && !validRequest)
          || (classificationFailed && Object.hasOwn(item, 'selectedConditionModuleIds'))
          || (classificationFailed && Object.hasOwn(item, 'builtinRequest'))) {
          fail('STATE_INVALID', '出图队列缺少已定稿的 ImageGen 请求');
        }
      }
    }
    const enabledSheets = new Set(SHEET_ORDER.filter((sheet) => (
      scope.itemKeys.some((key) => itemsByKey.get(key).sheetName === sheet)
    )));
    return Object.freeze({
      version: queue.version,
      operation,
      keys,
      batchCandidateKeys,
      scopedKeys: scopeKeys,
      claimableKeys: new Set(scope.itemKeys.filter((key) => !classificationFailedKeys.has(key))),
      classificationFailedKeys,
      enabledSheets,
      assetRegistration,
      assetTableSource,
      usesCurrentFormalAssets,
      itemsByKey
    });
  }
  if (Object.hasOwn(queue, 'preparationScope') || Object.hasOwn(queue, 'activeScope')) {
    fail('STATE_INVALID', '未绑定内置提示词批次的队列不能携带出图作用域');
  }
  return Object.freeze({
    version: queue.version,
    operation,
    keys,
    batchCandidateKeys: new Set(),
    scopedKeys: new Set(),
    claimableKeys: new Set(),
    classificationFailedKeys: new Set(),
    enabledSheets: new Set(),
    assetRegistration,
    assetTableSource,
    usesCurrentFormalAssets,
    itemsByKey
  });
};

export const validatePresetShape = (preset) => {
  const legacyPreset = preset?.version === 6;
  const concurrentPreset = [8, 9].includes(preset?.version);
  const rebuildAwarePreset = preset?.version === 9;
  if (
    !((rebuildAwarePreset && exactKeys(preset, [
      'version', 'catalogFingerprint', 'routeFingerprintsBySheet', 'confirmedAt', 'completionPolicy',
      'promptPresetId', 'styleId', 'generationLimit', 'builtinConcurrency', 'enabledSheets', 'referencesBySheet',
      'referenceModeBySheet', 'promptOverridesBySheet', 'customFieldSchemaFingerprintsBySheet'
    ])) || exactKeys(preset, [
      'version', 'catalogFingerprint', 'routeFingerprintsBySheet', 'confirmedAt',
      'promptPresetId', 'styleId', 'generationLimit', 'builtinConcurrency', 'enabledSheets', 'referencesBySheet',
      'referenceModeBySheet', 'promptOverridesBySheet', 'customFieldSchemaFingerprintsBySheet'
    ]) || exactKeys(preset, [
      'version', 'catalogFingerprint', 'routeFingerprintsBySheet', 'confirmedAt',
      'promptPresetId', 'styleId', 'generationLimit', 'enabledSheets', 'referencesBySheet',
      'referenceModeBySheet', 'promptOverridesBySheet', 'customFieldSchemaFingerprintsBySheet'
    ]) || (legacyPreset && exactKeys(preset, [
      'version', 'catalogFingerprint', 'routeFingerprintsBySheet', 'confirmedAt',
      'styleId', 'generationLimit', 'enabledSheets', 'referencesBySheet',
      'referenceModeBySheet', 'promptOverridesBySheet'
    ])))
    || ![6, PRESET_VERSION, 8, 9].includes(preset.version)
    || !SHA256_PATTERN.test(cleanText(preset.catalogFingerprint))
    || (!legacyPreset && (typeof preset.promptPresetId !== 'string'
      || !/^[a-z0-9][a-z0-9._-]*$/u.test(preset.promptPresetId)))
    || !Number.isFinite(Date.parse(preset.confirmedAt))
    || (rebuildAwarePreset && !['incremental', 'rebuild'].includes(preset.completionPolicy))
    || !STYLE_SET.has(preset.styleId)
    || !validGenerationLimit(preset.generationLimit)
    || (concurrentPreset && (!Number.isInteger(preset.builtinConcurrency) || preset.builtinConcurrency < 1 || preset.builtinConcurrency > 4))
    || !Array.isArray(preset.enabledSheets)
    || !preset.enabledSheets.length
    || new Set(preset.enabledSheets).size !== preset.enabledSheets.length
    || preset.enabledSheets.some((sheet) => !SHEET_SET.has(sheet))
    || !isDeepStrictEqual(preset.enabledSheets, SHEET_ORDER.filter((sheet) => preset.enabledSheets.includes(sheet)))
    || !exactKeys(preset.routeFingerprintsBySheet, preset.enabledSheets)
    || preset.enabledSheets.some((sheet) => !SHA256_PATTERN.test(cleanText(preset.routeFingerprintsBySheet[sheet])))
    || !exactKeys(preset.referencesBySheet, SHEET_ORDER)
    || !exactKeys(preset.referenceModeBySheet, SHEET_ORDER)
    || !exactKeys(preset.promptOverridesBySheet, SHEET_ORDER)
    || (!legacyPreset && !exactKeys(preset.customFieldSchemaFingerprintsBySheet, SHEET_ORDER))
  ) {
    fail('STATE_INVALID', '内置提示词预设结构无效');
  }
  for (const sheet of SHEET_ORDER) {
    const references = preset.referencesBySheet[sheet];
    const referenceMode = preset.referenceModeBySheet[sheet];
    const override = preset.promptOverridesBySheet[sheet];
    const schemaFingerprint = preset.customFieldSchemaFingerprintsBySheet?.[sheet];
    if (
      !Array.isArray(references)
      || references.length > 16
      || !REFERENCE_MODES.has(referenceMode)
      || (references.length === 0 && referenceMode !== 'style')
      || (referenceMode === 'visual_consistency' && references.length < 2)
      || !(exactKeys(override, ['routeMode', 'promptText']) || exactKeys(override, ['routeMode', 'promptText', 'customFieldLabels']))
      || (!legacyPreset && !SHA256_PATTERN.test(cleanText(schemaFingerprint)))
      || !['default', 'reference'].includes(override.routeMode)
      || typeof override.promptText !== 'string'
      || override.promptText.length > MAX_TEXT_FIELD
      || (override.customFieldLabels !== undefined && (
        !Array.isArray(override.customFieldLabels)
        || override.customFieldLabels.length > 24
        || new Set(override.customFieldLabels.map((label) => typeof label === 'string' ? label.toLocaleLowerCase('zh-CN') : '')).size !== override.customFieldLabels.length
        || override.customFieldLabels.some((label) => typeof label !== 'string' || !label || label !== label.trim() || label.length > 80 || /[:\r\n]/u.test(label))
      ))
    ) {
      fail('STATE_INVALID', '内置提示词预设分类配置无效');
    }
    for (const snapshot of references) {
      if (
        !exactKeys(snapshot, ['path', 'sourceName', 'size', 'sha256'])
        || !isSafeRelativePath(snapshot.path, { prefix: 'cache/内置参考图' })
        || !cleanText(snapshot.sourceName)
        || !Number.isSafeInteger(snapshot.size)
        || snapshot.size < 1
        || snapshot.size > 20 * 1024 * 1024
        || !SHA256_PATTERN.test(cleanText(snapshot.sha256))
      ) {
        fail('STATE_INVALID', '内置参考图快照结构无效');
      }
    }
  }
  return preset;
};

export const validateBatchShape = (batch) => {
  if (!isObject(batch)) fail('STATE_INVALID', '队列中的内置提示词批次结构无效');
  validatePresetShape(batch);
  return Object.freeze({ presetFields: batch });
};

export const emptyCounts = () => ({
  total: 0,
  selected: 0,
  unselected: 0,
  pending: 0,
  completed: 0,
  failed: 0,
  active: 0
});

const builtinFailureIsTerminal = (state) => {
  if (state?.terminal === true) return true;
  const ledgerAttempts = state?.attemptLedger?.builtin?.attempts;
  const attempts = Number.isSafeInteger(ledgerAttempts) ? ledgerAttempts : state?.attempts;
  return Number.isSafeInteger(attempts) && attempts >= MAX_IMAGE_ATTEMPTS;
};

export const validateProgress = (progress, queue, queueInfo) => {
  if (
    progress.version !== PROGRESS_VERSION
    || progress.routingFingerprint !== queue.routingFingerprint
    || !isObject(progress.items)
    || (progress.queueCancellation !== undefined && (
      !exactKeys(progress.queueCancellation, ['version', 'routingFingerprint', 'cancelledAt'])
      || progress.queueCancellation.version !== 1
      || progress.queueCancellation.routingFingerprint !== queue.routingFingerprint
      || !Number.isFinite(Date.parse(progress.queueCancellation.cancelledAt))
    ))
  ) {
    fail('STATE_INVALID', '出图进度结构或队列绑定无效');
  }
  for (const key of Object.keys(progress.items)) {
    if (!queueInfo.keys.has(key)) fail('STATE_INVALID', '出图进度包含当前队列之外的资产项');
  }
  const counts = emptyCounts();
  const scopedItems = queue.items.filter((item) => queueInfo.scopedKeys.has(item.key));
  counts.total = scopedItems.length;
  counts.selected = scopedItems.length;
  const activeBackends = new Set();
  for (const item of scopedItems) {
    const state = progress.items[item.key];
    if (queueInfo.classificationFailedKeys.has(item.key)) {
      const expectedFailure = queue.classificationFailures.find(({ key }) => key === item.key);
      if (!isObject(state)
        || state.status !== 'classification_failed'
        || state.backend !== 'builtin'
        || state.terminal !== true
        || state.inputFingerprint !== item.inputFingerprint
        || state.assetFingerprint !== item.assetFingerprint
        || state.assetInputFingerprint !== item.assetInputFingerprint
        || !exactKeys(state.classificationFailure, ['version', 'reasonCode'])
        || state.classificationFailure.version !== 1
        || state.classificationFailure.reasonCode !== expectedFailure.reasonCode) {
        fail('STATE_INVALID', '分类失败资产缺少不可领取的 classification_failed 进度终态');
      }
      counts.failed += 1;
      continue;
    }
    if (state === undefined) {
      counts.pending += 1;
      continue;
    }
    if (!isObject(state)) fail('STATE_INVALID', '出图进度资产状态无效');
    if (state.inputFingerprint !== undefined && state.inputFingerprint !== item.inputFingerprint) {
      fail('STATE_INVALID', '出图进度与当前队列资产指纹不一致');
    }
    if (state.assetFingerprint !== undefined && state.assetFingerprint !== item.assetFingerprint) {
      fail('STATE_INVALID', '出图进度与当前队列资产指纹不一致');
    }
    if (state.transition !== undefined) {
      if (!TRANSITIONS.has(state.transition) || state.backend !== 'builtin') {
        fail('STATE_INVALID', '出图进度转换状态无效');
      }
      counts.active += 1;
      activeBackends.add('builtin');
      continue;
    }
    if (state.status === undefined) {
      counts.pending += 1;
      continue;
    }
    if (!PROGRESS_STATUSES.has(state.status)
      || state.status === 'classification_failed'
      || !PROGRESS_BACKENDS.has(state.backend)) {
      fail('STATE_INVALID', '出图进度资产状态无效');
    }
    if (state.status === 'completed') {
      if (state.assetFingerprint !== item.assetFingerprint
        || state.assetInputFingerprint !== item.assetInputFingerprint) {
        fail('STATE_INVALID', '已完成出图状态缺少当前资产输入身份');
      }
      counts.completed += 1;
    }
    else if (state.status === 'failed') {
      if (state.backend === 'builtin' && !builtinFailureIsTerminal(state)) counts.pending += 1;
      else counts.failed += 1;
    }
    else {
      counts.active += 1;
      activeBackends.add(state.backend);
    }
  }
  return Object.freeze({ counts, activeBackends });
};

export const validateLock = (lock, queueInfo = null) => {
  if (
    !isObject(lock)
    || lock.protocolVersion !== LOCK_PROTOCOL_VERSION
    || !['transient', 'durable'].includes(lock.leaseMode)
    || !cleanText(lock.kind)
    || !cleanText(lock.key)
    || !cleanText(lock.token)
    || !Number.isSafeInteger(lock.processId)
    || lock.processId < 1
    || !cleanText(lock.host)
    || !Number.isFinite(Date.parse(lock.createdAt))
    || !Number.isFinite(Date.parse(lock.updatedAt))
  ) {
    fail('STATE_INVALID', '流水线锁结构无效');
  }
  if (lock.kind === 'image_generation' && queueInfo && !queueInfo.scopedKeys.has(lock.key)) {
    fail('STATE_INVALID', '内置出图锁无法绑定到当前活动窗口');
  }
  return lock;
};

export const publicSummary = ({
  projectId,
  status,
  reasonCode,
  queueEstablished = false,
  presetConfigured = false,
  counts = emptyCounts(),
  quota = { limit: null, claimed: 0, remaining: null },
  activeBackend = null,
  enabledSheets = [],
  concurrency = { configured: 3, effective: 3 }
}) => Object.freeze({
  version: CODEX_IMAGEGEN_HANDOFF_SUMMARY_VERSION,
  projectId,
  status,
  reasonCode,
  message: REASON_MESSAGES[reasonCode],
  queueEstablished,
  presetConfigured,
  counts: Object.freeze({ ...counts }),
  quota: Object.freeze({ ...quota }),
  activeBackend,
  enabledSheets: Object.freeze([...enabledSheets]),
  concurrency: Object.freeze({ ...concurrency })
});

export const activeBackendFrom = (backends, locks) => {
  const values = new Set(backends);
  for (const lock of locks) {
    if (!lock) continue;
    if (lock.kind === 'image_generation'
      || (lock.kind === 'project_execution' && lock.owner === 'builtin-imagegen')) values.add('builtin');
    else if (lock.kind === 'image_generation_batch') values.add('api');
    else values.add('other');
  }
  if (values.size > 1) return 'multiple';
  return values.values().next().value || 'other';
};

export const activeReason = (backend) => backend === 'builtin'
  ? 'BUILTIN_ACTIVE'
  : backend === 'api'
    ? 'API_ACTIVE'
    : backend === 'multiple'
      ? 'MULTIPLE_ACTIVE'
      : 'PIPELINE_ACTIVE';

export const quotaSummary = (batch, progress, queueInfo, generationSession = null) => {
  const session = generationSession === null
    ? batch.presetFields.confirmedAt
    : cleanText(generationSession);
  // A finite batch is a success quota.  A claim, retry, failure or protected
  // recovery does not consume it; only a completed state bound to this stable
  // batch session is authoritative enough to count.
  const configuredSheets = Array.isArray(batch.presetFields.enabledSheets)
    ? batch.presetFields.enabledSheets.map(cleanText).filter(Boolean)
    : [];
  const sheetFor = (key, item) => {
    const declared = cleanText(item?.sheetName);
    if (declared) return declared;
    const separator = String(key).indexOf(':');
    return separator > 0 ? String(key).slice(0, separator) : String(key);
  };
  const enabledSheets = configuredSheets.length > 0
    ? [...new Set(configuredSheets)]
    : [...new Set([...queueInfo.batchCandidateKeys].map((key) => (
      sheetFor(key, queueInfo.itemsByKey?.get(key))
    )))];
  const completedBySheet = new Map();
  let claimed = 0;
  for (const [key, state] of Object.entries(progress.items)) {
    if (!queueInfo.batchCandidateKeys.has(key)
      || !isObject(state)
      || state.backend !== 'builtin'
      || cleanText(state.builtinGenerationSession) !== session) continue;
    const item = queueInfo.itemsByKey?.get(key);
    const transition = state.transition;
    if (state.integrityState !== undefined
      && !['clear', 'integrity_blocked'].includes(state.integrityState)) {
      fail('STATE_INVALID', `当前内置出图批次包含无法证明结果的完整性状态：${key}`);
    }
    if (transition !== undefined && !TRANSITIONS.has(transition)) {
      fail('STATE_INVALID', `当前内置出图批次包含无法证明结果的过渡状态：${key}`);
    }
    if (transition !== undefined && state.status !== undefined) {
      fail('STATE_INVALID', `当前内置出图批次包含冲突的状态与过渡标记：${key}`);
    }
    if (state.integrityState === 'integrity_blocked') {
      if (transition !== undefined) {
        fail('STATE_INVALID', `当前内置出图批次包含冲突的完整性与过渡状态：${key}`);
      }
      continue;
    }
    if (state.status === 'completed') {
      if (!item
        || state.inputFingerprint !== item.inputFingerprint
        || state.assetFingerprint !== item.assetFingerprint
        || state.assetInputFingerprint !== item.assetInputFingerprint) {
        fail('STATE_INVALID', `当前内置出图批次的完成身份无法证明：${key}`);
      }
      claimed += 1;
      const sheet = sheetFor(key, item);
      completedBySheet.set(sheet, (completedBySheet.get(sheet) ?? 0) + 1);
      continue;
    }
    if (state.status === 'generating'
      || ['failed', 'classification_failed', 'blocked', 'integrity_blocked', 'quarantined', 'isolated', 'cancelled'].includes(state.status)
      || transition !== undefined) continue;
    fail('STATE_INVALID', `当前内置出图批次包含无法证明结果的旧状态：${key}`);
  }
  const limit = batch.presetFields.generationLimit;
  return {
    limit,
    claimed,
    remaining: limit === 0 ? null : enabledSheets.reduce(
      (total, sheet) => total + Math.max(0, limit - (completedBySheet.get(sheet) ?? 0)), 0
    )
  };
};

export const generationBatchCounts = (batch, progress, queue, queueInfo, counts) => {
  const limit = batch.presetFields.generationLimit;
  if (limit === 0) return Object.freeze({ ...counts });
  const session = cleanText(batch.presetFields.confirmedAt);
  const scopedItems = queue.items.filter((item) => queueInfo.scopedKeys.has(item.key));
  let claimed = 0;
  let completed = 0;
  let failed = 0;
  let active = 0;
  for (const item of scopedItems) {
    const state = progress.items[item.key];
    if (!isObject(state)
      || state.backend !== 'builtin'
      || cleanText(state.builtinGenerationSession) !== session) continue;
    claimed += 1;
    if (state.status === 'completed') completed += 1;
    else if (state.status === 'classification_failed'
      || (state.status === 'failed' && builtinFailureIsTerminal(state))) failed += 1;
    else if (state.status === 'generating' || state.transition !== undefined) active += 1;
  }
  // Progress written before stable batch sessions used an execution id (or no
  // session at all). Preserve those active/terminal states during upgrade;
  // once a current-batch claim exists, the stable-session view takes over.
  if (claimed === 0 && (counts.active > 0 || counts.pending === 0)) {
    return Object.freeze({ ...counts });
  }
  // A finite v1.3 scope is frozen at dispatch: it already contains up to the
  // configured limit for every enabled sheet.  Do not collapse that fixed
  // per-sheet membership back into a single global limit for the UI status.
  const selected = scopedItems.length;
  return Object.freeze({
    total: counts.total,
    selected,
    unselected: Math.max(0, counts.total - selected),
    pending: Math.max(0, selected - completed - failed - active),
    completed,
    failed,
    active
  });
};

export const generationBatchStatus = (batch, progress, queue, queueInfo, queueCounts) => {
  const quota = quotaSummary(batch, progress, queueInfo);
  const counts = generationBatchCounts(batch, progress, queue, queueInfo, queueCounts);
  const windowSettled = counts.pending === 0 && counts.active === 0;
  const canExpand = queue.activeScope?.hasMore === true;
  const reasonCode = quota.limit !== 0 && quota.remaining === 0 && windowSettled
    ? 'GENERATION_LIMIT_REACHED'
    : windowSettled && !canExpand ? 'QUEUE_TERMINAL' : null;
  return Object.freeze({ quota, counts, reasonCode });
};

export const batchMatchesPreset = (batch, preset) => isDeepStrictEqual(batch.presetFields, preset);

export const makeHandoffText = makeImagegenOrchestratorHandoffText;
