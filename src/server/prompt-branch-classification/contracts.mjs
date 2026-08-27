import { createHash } from 'node:crypto';
import { isAbsolute, posix, win32 } from 'node:path';

import { imageQueueScopeIsValid } from '../../../engine/scripts/lib/image_queue_item_builder.mjs';

export const CLASSIFICATION_VERSION = 2;
export const SHA256_PATTERN = /^[a-f0-9]{64}$/u;

const MAX_QUEUE_ITEMS = 50_000;
const VALID_SHEETS = new Set(['角色', '生物', '群演', '场景', '道具']);
const RUN_ID_PATTERN = /^builtin-run-[a-f0-9]{32}$/u;

export class PromptBranchClassificationError extends Error {
  constructor(code, message, cause = null) {
    super(message);
    this.name = 'PromptBranchClassificationError';
    this.code = code;
    this.cause = cause;
  }
}

export const fail = (code, message, cause = null) => {
  throw new PromptBranchClassificationError(code, message, cause);
};

export const exactKeys = (value, keys) => value !== null
  && typeof value === 'object'
  && !Array.isArray(value)
  && Object.keys(value).length === keys.length
  && keys.every((key) => Object.hasOwn(value, key));

const normalizeEnum = (value, allowed, legacy = {}) => {
  const text = String(value ?? '').trim().replaceAll('_', '-');
  if (allowed.includes(text)) return text;
  return Object.entries(legacy).find(([, label]) => label === text)?.[0] ?? null;
};

const sha256Json = (value) => createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
const safeReferencePath = (value) => {
  if (typeof value !== 'string' || !value || value.length > 4096
    || /\u0000|[\r\n]/u.test(value) || isAbsolute(value)
    || posix.isAbsolute(value) || win32.isAbsolute(value)) return false;
  const parts = value.split(/[\\/]/u);
  return parts.length >= 3 && parts[0] === 'cache' && parts[1] === '内置参考图'
    && parts.every((part) => part && part !== '.' && part !== '..');
};

export const validateBaseQueue = (queue, catalog) => {
  if (!queue
    || typeof queue !== 'object'
    || Array.isArray(queue)
    || ![4, 5].includes(queue.version)
    || !Array.isArray(queue.items)) {
    fail('BASE_QUEUE_INVALID', '基础出图队列结构无效');
  }
  if (queue.operation === 'reference_redraw') {
    fail('UNSUPPORTED_QUEUE_MODE', '目录重绘队列不执行提示词分支分类');
  }
  if (queue.conditionMatching) {
    fail('BASE_QUEUE_NOT_REFRESHED', '基础队列没有在无分支匹配状态下完成刷新');
  }
  if (queue.items.length > MAX_QUEUE_ITEMS) {
    fail('CLASSIFICATION_TOO_LARGE', '提示词分支分类项超过 50000 条限制');
  }
  const batch = queue.builtinPromptBatch;
  if (!batch || typeof batch !== 'object' || Array.isArray(batch)) {
    fail('BUILTIN_PROMPT_BATCH_REQUIRED', '请先确认内置提示词风格、生成类型与参考图方式');
  }
  const style = normalizeEnum(batch.styleId, catalog.enums.styles, catalog.legacyNames.styles);
  if (!style) fail('BUILTIN_PROMPT_BATCH_INVALID', '内置提示词批次风格无效');
  const enabledSheets = Array.isArray(batch.enabledSheets) ? batch.enabledSheets : [];
  if (!enabledSheets.length
    || new Set(enabledSheets).size !== enabledSheets.length
    || enabledSheets.some((sheet) => !VALID_SHEETS.has(sheet))) {
    fail('BUILTIN_PROMPT_BATCH_INVALID', '内置提示词批次缺少有效的已选类别');
  }
  if (!batch.routeFingerprintsBySheet
    || typeof batch.routeFingerprintsBySheet !== 'object'
    || Array.isArray(batch.routeFingerprintsBySheet)
    || enabledSheets.some((sheet) => !SHA256_PATTERN.test(
      String(batch.routeFingerprintsBySheet[sheet] ?? '').trim()
    ))) {
    fail('BUILTIN_PROMPT_BATCH_INVALID', '内置提示词批次缺少已启用类别的路由指纹');
  }
  const hasPreparationScope = Object.hasOwn(queue, 'preparationScope');
  const hasActiveScope = Object.hasOwn(queue, 'activeScope');
  if ((queue.version === 4 && (!hasPreparationScope || hasActiveScope))
    || (queue.version === 5 && (!hasActiveScope || hasPreparationScope))) {
    fail(
      'BASE_QUEUE_INVALID',
      queue.version === 4
        ? '基础 v4 出图队列只能包含 preparationScope v1'
        : '基础 v5 出图队列只能包含 activeScope v2'
    );
  }
  const scope = queue.version === 4 ? queue.preparationScope : queue.activeScope;
  const scopeVersion = queue.version === 4 ? 1 : 2;
  if (!imageQueueScopeIsValid(scope, {
    expectedVersion: scopeVersion,
    batchConfirmedAt: batch.confirmedAt,
    items: queue.items,
    enabledSheets,
  })) {
    fail('BASE_QUEUE_INVALID', '基础出图队列缺少严格绑定当前批次的分类作用域');
  }
  const candidateSnapshot = queue.candidateSnapshot;
  if (!exactKeys(candidateSnapshot, [
    'version', 'runId', 'batchFingerprint', 'candidateFingerprint'
  ])
    || candidateSnapshot.version !== 1
    || !RUN_ID_PATTERN.test(candidateSnapshot.runId)
    || !SHA256_PATTERN.test(candidateSnapshot.batchFingerprint)
    || candidateSnapshot.candidateFingerprint !== scope.candidateFingerprint) {
    fail('BASE_QUEUE_INVALID', '基础出图队列缺少与范围一致的冻结候选引用');
  }
  const scopedKeys = new Set(scope.itemKeys);
  if (queue.items.some((item) => scopedKeys.has(item?.key)
    && (Object.hasOwn(item ?? {}, 'selectedConditionModuleIds')
      || Object.hasOwn(item ?? {}, 'builtinRequest')))) {
    fail('BASE_QUEUE_NOT_REFRESHED', '基础队列的当前分类范围没有在无分支匹配状态下完成刷新');
  }
  const keys = new Set();
  const queueItemsByKey = new Map();
  for (const [index, item] of queue.items.entries()) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      fail('BASE_QUEUE_INVALID', `基础队列第 ${index + 1} 项无效`);
    }
    const key = String(item.key ?? '').trim();
    const sheetName = String(item.sheetName ?? '').trim();
    const assetName = String(item.assetName ?? '').trim();
    const productionNotes = String(item.productionNotes ?? '').trim();
    const assetFingerprint = String(item.assetFingerprint ?? '').trim();
    const assetInputFingerprint = String(item.assetInputFingerprint ?? '').trim();
    const inputFingerprint = String(item.inputFingerprint ?? '').trim();
    if (!key
      || key.length > 200
      || /[\\/\u0000-\u001f\u007f]/u.test(key)
      || keys.has(key)) {
      fail('BASE_QUEUE_INVALID', `基础队列第 ${index + 1} 项 key 无效或重复`);
    }
    if (!VALID_SHEETS.has(sheetName) || !assetName || !productionNotes) {
      fail('BASE_QUEUE_INVALID', `基础队列第 ${index + 1} 项缺少资产或制作说明`);
    }
    if (!SHA256_PATTERN.test(assetFingerprint)
      || !SHA256_PATTERN.test(assetInputFingerprint)
      || !SHA256_PATTERN.test(inputFingerprint)) {
      fail('BASE_QUEUE_INVALID', `基础队列第 ${index + 1} 项缺少严格的资产、资产输入或任务输入指纹`);
    }
    keys.add(key);
    queueItemsByKey.set(key, item);
  }
  const items = scope.itemKeys.map((scopeKey, index) => {
    const item = queueItemsByKey.get(scopeKey);
    const key = String(item.key).trim();
    const sheetName = String(item.sheetName).trim();
    const assetName = String(item.assetName).trim();
    const productionNotes = String(item.productionNotes).trim();
    const assetFingerprint = String(item.assetFingerprint).trim();
    const assetInputFingerprint = String(item.assetInputFingerprint).trim();
    const asset = normalizeEnum(sheetName, catalog.enums.assets, catalog.legacyNames.assets);
    const references = batch.referencesBySheet?.[sheetName];
    if (!Array.isArray(references)) {
      fail('BUILTIN_PROMPT_BATCH_INVALID', `内置提示词批次缺少 ${sheetName} 参考图配置`);
    }
    const configuredMode = normalizeEnum(
      batch.referenceModeBySheet?.[sheetName],
      catalog.enums.referenceModes,
      catalog.legacyNames.referenceModes
    );
    const referenceMode = references.length === 0 ? 'none' : configuredMode;
    const promptPresetId = String(batch.promptPresetId ?? '').trim();
    const customFieldSchemaFingerprint = String(batch.customFieldSchemaFingerprintsBySheet?.[sheetName] ?? '').trim();
    const sourceInputFingerprint = String(item.inputFingerprint ?? '').trim();
    const routeFingerprint = String(batch.routeFingerprintsBySheet?.[sheetName] ?? '').trim();
    if (!asset || !referenceMode) {
      fail('BUILTIN_PROMPT_BATCH_INVALID', `内置提示词批次的 ${sheetName} 路由无效`);
    }
    if ((promptPresetId || customFieldSchemaFingerprint)
      && (!/^[a-z0-9][a-z0-9._-]*$/u.test(promptPresetId) || !SHA256_PATTERN.test(customFieldSchemaFingerprint))) {
      fail('BUILTIN_PROMPT_BATCH_INVALID', `内置提示词批次的 ${sheetName} 模板绑定无效`);
    }
    if (!SHA256_PATTERN.test(sourceInputFingerprint)
      || !SHA256_PATTERN.test(routeFingerprint)) {
      fail('BUILTIN_PROMPT_BATCH_INVALID', `内置提示词批次的 ${sheetName} 输入指纹无效`);
    }
    const referenceSnapshots = references.map((entry) => ({
      path: String(entry?.path ?? '').trim(),
      sourceName: String(entry?.sourceName ?? '').trim(),
      size: entry?.size,
      sha256: String(entry?.sha256 ?? '').trim()
    }));
    if (referenceSnapshots.some((entry) => !safeReferencePath(entry.path)
      || !entry.sourceName || entry.sourceName.length > 512
      || !Number.isSafeInteger(entry.size) || entry.size < 1 || entry.size > 20 * 1024 * 1024
      || !SHA256_PATTERN.test(entry.sha256))) {
      fail('BUILTIN_PROMPT_BATCH_INVALID', `内置提示词批次的 ${sheetName} 参考图指纹无效`);
    }
    const referenceSha256 = referenceSnapshots.map(({ sha256 }) => sha256).sort();
    const rawPlan = item.promptPreparationPlan;
    let placeholderPlan = [];
    if (rawPlan !== undefined) {
      if (!rawPlan || typeof rawPlan !== 'object' || Array.isArray(rawPlan)
        || rawPlan.version !== 1 || !Array.isArray(rawPlan.items)) {
        fail('BASE_QUEUE_INVALID', `基础队列第 ${index + 1} 项的 Prompt 准备计划无效`);
      }
      placeholderPlan = rawPlan.items.map((entry, entryIndex) => {
        if (!exactKeys(entry, ['field', 'occurrence', 'mode', 'marker', 'instruction'])
          || typeof entry.field !== 'string' || !entry.field.trim()
          || !Number.isSafeInteger(entry.occurrence) || entry.occurrence < 1
          || !['field', 'inline'].includes(entry.mode)
          || typeof entry.marker !== 'string' || !entry.marker.trim()
          || typeof entry.instruction !== 'string' || !entry.instruction.trim()) {
          fail('BASE_QUEUE_INVALID', `基础队列第 ${index + 1} 项的 Prompt 占位符 ${entryIndex + 1} 无效`);
        }
        return Object.freeze({
          field: entry.field.trim(), occurrence: entry.occurrence, mode: entry.mode,
          marker: entry.marker.trim(), instruction: entry.instruction.trim()
        });
      });
    }
    return {
      key, sheetName, assetName, productionNotes, style, asset, referenceMode,
      promptPresetId, customFieldSchemaFingerprint, placeholderPlan,
      assetFingerprint, assetInputFingerprint, sourceInputFingerprint, routeFingerprint,
      referenceAnalysisFingerprint: sha256Json([...new Set(referenceSha256)]),
      referenceSnapshots
    };
  });
  return { items, batch, queueVersion: queue.version, scope, scopedKeys, candidateSnapshot };
};

export const candidateForRequest = (module) => ({
  id: module.id,
  displayName: module.displayName,
  family: module.family,
  definition: module.classifier.definition,
  selectionPolicy: module.classifier.selectionPolicy,
  controlDimensions: [...module.classifier.controlDimensions],
  tieBreak: module.classifier.tieBreak,
  noDefault: module.classifier.noDefault
});

export const pageSchema = (pageItems) => {
  if (!Array.isArray(pageItems) || pageItems.length !== 1) {
    fail('INVALID_CLASSIFICATION_PAGE', '提示词分支分类输出合同必须且只能绑定一个资产');
  }
  const [pageItem] = pageItems;
  const candidateIds = [...new Set(pageItem.candidates.map(({ id }) => id))];
  const placeholderPlan = pageItem.placeholderPlan ?? [];
  const placeholderEnum = (property) => [
    ...new Set(placeholderPlan.map((entry) => entry[property]))
  ];
  return {
    type: 'object',
    properties: {
      completed: { type: 'boolean', enum: [true] },
      action: { type: 'string', enum: ['classify-prompt-branches'] },
      summary: { type: 'string', minLength: 1, maxLength: 240 },
      assignments: {
        type: 'array',
        minItems: 1,
        maxItems: 1,
        items: {
          type: 'object',
          properties: {
            key: { type: 'string', enum: [pageItem.key] },
            selectedConditionModuleIds: {
              type: 'array',
              minItems: 0,
              maxItems: candidateIds.length,
              items: candidateIds.length
                ? { type: 'string', enum: candidateIds }
                : { type: 'string' }
            },
            placeholderValues: {
              type: 'array',
              minItems: placeholderPlan.length,
              maxItems: placeholderPlan.length,
              items: {
                type: 'object',
                properties: {
                  field: placeholderPlan.length
                    ? { type: 'string', enum: placeholderEnum('field') }
                    : { type: 'string', minLength: 1, maxLength: 80 },
                  occurrence: placeholderPlan.length
                    ? { type: 'integer', enum: placeholderEnum('occurrence') }
                    : { type: 'integer', minimum: 1, maximum: 64 },
                  marker: placeholderPlan.length
                    ? { type: 'string', enum: placeholderEnum('marker') }
                    : { type: 'string', minLength: 1, maxLength: 4096 },
                  value: { type: 'string', minLength: 1, maxLength: 32767 }
                },
                required: ['field', 'occurrence', 'marker', 'value'],
                additionalProperties: false
              }
            }
          },
          required: ['key', 'selectedConditionModuleIds', 'placeholderValues'],
          additionalProperties: false
        }
      }
    },
    required: ['completed', 'action', 'summary', 'assignments'],
    additionalProperties: false
  };
};
