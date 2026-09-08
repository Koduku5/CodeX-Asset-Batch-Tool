import {
  MAX_PROMPT_PRESET_COUNT,
  MAX_PROMPT_PRESET_NAME_LENGTH,
  MAX_PROMPT_PRESET_SOURCE_LENGTH,
  MAX_PROMPT_PRESET_STATE_BYTES,
  MAX_PROMPT_PRESET_UPDATED_AT_LENGTH,
  PROMPT_PRESET_ID_PATTERN,
} from '../../../shared/prompt-preset-state-contract.mjs';
import {
  routePresetMergeTargetIndex,
  routePresetNamesEqual,
} from '../route-module-workbench.mjs';
import { PortablePresetImportError, portablePresetIssue, throwPortablePresetIssues } from './issues.mjs';
import { validateDerivationPresets } from '../../../shared/derivation-preset-contract.mjs';

const PRESET_KEYS = ['id', 'name', 'revision', 'source', 'updatedAt', 'templates', 'modules'];
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const canonical = (value) => {
  if (Array.isArray(value)) return value.map(canonical);
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
};

const canonicalPreset = (preset) => canonical({
  ...preset,
  modules: [...preset.modules].sort((left, right) => String(left.id).localeCompare(String(right.id))),
});
const presetsEqual = (left, right) => (
  JSON.stringify(canonicalPreset(left)) === JSON.stringify(canonicalPreset(right))
);

const asRecord = (entry) => entry?.preset ? {
  ...entry,
  identityMode: entry.identityMode === 'stable-id' ? 'stable-id' : 'id-or-name',
} : {
  fileName: String(entry?.source || '（导入批次）'),
  presetIndex: null,
  presetId: typeof entry?.id === 'string' ? entry.id : null,
  preset: entry,
  identityMode: 'id-or-name',
};

const contextOf = (record) => ({
  fileName: record?.fileName || '（导入批次）',
  presetIndex: record?.presetIndex ?? null,
  presetId: record?.presetId ?? record?.preset?.id ?? null,
});

const mergeIssue = (error, record, path = '$') => portablePresetIssue({
  ...contextOf(record),
  code: error?.code || 'AMBIGUOUS_PRESET_IDENTITY',
  path,
  message: String(error?.message || '预设身份冲突'),
});

function mergeRecordTargetIndex(candidate, existingRecords) {
  const candidateId = String(candidate?.preset?.id ?? '').trim();
  const exactIdIndex = existingRecords.findIndex((entry) => (
    String(entry?.preset?.id ?? '').trim() === candidateId
  ));
  if (candidate.identityMode === 'stable-id'
    || (exactIdIndex >= 0 && existingRecords[exactIdIndex].identityMode === 'stable-id')) {
    return exactIdIndex;
  }
  const mergeable = existingRecords
    .map((record, index) => ({ record, index }))
    .filter(({ record }) => record.identityMode !== 'stable-id');
  const sameNameMatches = mergeable.filter(({ record }) => routePresetNamesEqual(
    record.preset?.name,
    candidate.preset?.name,
  ));
  if (sameNameMatches.length > 1) {
    const error = new Error(
      `预设“${String(candidate.preset?.name || candidateId)}”同时命中多个同名预设；请先重命后再导入`,
    );
    error.code = 'AMBIGUOUS_PRESET_IDENTITY';
    throw error;
  }
  const mergeableIndex = routePresetMergeTargetIndex(
    candidate.preset,
    mergeable.map(({ record }) => record.preset),
  );
  return mergeableIndex >= 0 ? mergeable[mergeableIndex].index : -1;
}

export function validatePortablePresetAggregate(presets, activePresetId, fallbackRecord = null) {
  const issues = [];
  const batchContext = contextOf(fallbackRecord);
  if (!Array.isArray(presets) || presets.length < 1 || presets.length > MAX_PROMPT_PRESET_COUNT) {
    issues.push(portablePresetIssue({ ...batchContext, code: 'PRESET_COUNT_LIMIT', path: 'presets', message: `预设总数必须在 1–${MAX_PROMPT_PRESET_COUNT} 之间` }));
  }
  const ids = new Set();
  (Array.isArray(presets) ? presets : []).forEach((preset, index) => {
    const record = index === presets.length - 1 && fallbackRecord ? fallbackRecord : asRecord(preset);
    const context = contextOf(record);
    const path = `presets[${index}]`;
    if (!isRecord(preset)) {
      issues.push(portablePresetIssue({ ...context, code: 'INVALID_PRESET', path, message: '预设必须是 JSON 对象' }));
      return;
    }
    const keys = Object.keys(preset);
    const unknown = keys.find((key) => !PRESET_KEYS.includes(key) && key !== 'derivationPresets');
    const missing = PRESET_KEYS.find((key) => !Object.prototype.hasOwnProperty.call(preset, key));
    if (unknown) issues.push(portablePresetIssue({ ...context, code: 'UNKNOWN_FIELD', path: `${path}.${unknown}`, message: `未知字段 ${unknown}` }));
    if (missing) issues.push(portablePresetIssue({ ...context, code: 'MISSING_FIELD', path: `${path}.${missing}`, message: `缺少必需字段 ${missing}` }));
    try { validateDerivationPresets(preset.derivationPresets); }
    catch (error) { issues.push(portablePresetIssue({ ...context, code: 'INVALID_DERIVATION_PRESETS', path: `${path}.derivationPresets`, message: error.message })); }
    if (typeof preset.id !== 'string' || !PROMPT_PRESET_ID_PATTERN.test(preset.id) || ids.has(preset.id)) issues.push(portablePresetIssue({ ...context, code: 'INVALID_OR_DUPLICATE_PRESET_ID', path: `${path}.id`, message: '稳定预设 ID 无效或重复' }));
    else ids.add(preset.id);
    if (typeof preset.name !== 'string' || !preset.name.trim() || preset.name.length > MAX_PROMPT_PRESET_NAME_LENGTH) issues.push(portablePresetIssue({ ...context, code: 'INVALID_PRESET_NAME', path: `${path}.name`, message: `名称必须是 1–${MAX_PROMPT_PRESET_NAME_LENGTH} 个字符` }));
    if (!Number.isSafeInteger(preset.revision) || preset.revision < 1) issues.push(portablePresetIssue({ ...context, code: 'INVALID_PRESET_REVISION', path: `${path}.revision`, message: 'revision 必须是大于等于 1 的安全整数' }));
    if (typeof preset.source !== 'string' || preset.source.length > MAX_PROMPT_PRESET_SOURCE_LENGTH) issues.push(portablePresetIssue({ ...context, code: 'INVALID_PRESET_SOURCE', path: `${path}.source`, message: '来源信息无效或过长' }));
    if (typeof preset.updatedAt !== 'string' || preset.updatedAt.length > MAX_PROMPT_PRESET_UPDATED_AT_LENGTH) issues.push(portablePresetIssue({ ...context, code: 'INVALID_PRESET_UPDATED_AT', path: `${path}.updatedAt`, message: '更新时间无效或过长' }));
    if (!isRecord(preset.templates) || !Array.isArray(preset.modules)) issues.push(portablePresetIssue({ ...context, code: 'INVALID_PRESET_CONTENT', path, message: 'templates 必须是对象且 modules 必须是数组' }));
  });
  if (typeof activePresetId !== 'string' || !PROMPT_PRESET_ID_PATTERN.test(activePresetId) || !ids.has(activePresetId)) {
    issues.push(portablePresetIssue({ ...batchContext, code: 'INVALID_ACTIVE_PRESET_ID', path: 'activePresetId', message: '当前预设 ID 不在待保存预设中' }));
  }
  if (!issues.length) {
    try {
      const bytes = new TextEncoder().encode(JSON.stringify({ version: 1, activePresetId, presets })).byteLength;
      if (bytes > MAX_PROMPT_PRESET_STATE_BYTES) issues.push(portablePresetIssue({ ...batchContext, code: 'PRESET_STATE_TOO_LARGE', path: '$', message: '预设总大小超过 4 MiB，未执行写入' }));
    } catch {
      issues.push(portablePresetIssue({ ...batchContext, code: 'PRESET_STATE_NOT_SERIALIZABLE', path: '$', message: '预设状态无法序列化' }));
    }
  }
  throwPortablePresetIssues(issues);
}

export function projectPortablePresetImport(currentPresets, incomingEntries, {
  preferredPresetId = null,
  protectedPresetIds = [],
} = {}) {
  const records = Array.from(incomingEntries ?? []).map(asRecord);
  const protectedIds = new Set(Array.from(protectedPresetIds ?? []).map(String));
  const nextRecords = Array.from(currentPresets ?? []).map(asRecord).map((record) => (
    protectedIds.has(record.preset?.id)
      ? { ...record, identityMode: 'stable-id' }
      : record
  ));
  for (const record of records) {
    let index;
    try { index = mergeRecordTargetIndex(record, nextRecords); }
    catch (error) { throw new PortablePresetImportError(mergeIssue(error, record)); }
    if (index >= 0) nextRecords[index] = record;
    else nextRecords.push(record);
  }
  const next = nextRecords.map((record) => record.preset);
  const fallbackPresetId = records.at(-1)?.preset.id ?? next[0]?.id ?? '';
  const selectedPresetId = typeof preferredPresetId === 'string'
    && next.some((preset) => preset.id === preferredPresetId)
    ? preferredPresetId
    : fallbackPresetId;
  validatePortablePresetAggregate(next, selectedPresetId, records.at(-1) ?? null);
  return { nextPresets: next, selectedPresetId };
}

export function commitPortablePresetImport(currentPresets, incomingEntries, commit, options) {
  if (typeof commit !== 'function') throw new TypeError('commit must be a function');
  const projected = projectPortablePresetImport(currentPresets, incomingEntries, options);
  commit(projected.nextPresets);
  return projected;
}

const summaryLabels = (items) => items.map((item, index) => {
  const duplicateName = items.some((candidate, candidateIndex) => (
    candidateIndex !== index
      && routePresetNamesEqual(candidate.record.preset.name, item.record.preset.name)
  ));
  const identity = duplicateName ? `（${item.record.preset.id}）` : '';
  return `${item.record.preset.name}${identity}${item.suffix || ''}`;
});

export function planPortablePresetImport(decodedEntries, currentPresets) {
  const selectedEntries = Array.from(decodedEntries ?? []);
  if (selectedEntries.length > MAX_PROMPT_PRESET_COUNT) {
    throw new PortablePresetImportError(portablePresetIssue({
      fileName: '（导入批次）',
      code: 'PRESET_COUNT_LIMIT',
      path: 'presets',
      message: `导入批次不能超过 ${MAX_PROMPT_PRESET_COUNT} 个预设`,
    }));
  }
  const consolidated = [];
  const selectedConflictIndexes = new Set();
  const selectedSameIndexes = new Set();
  const issues = [];
  const decodedRecords = selectedEntries.map(asRecord);
  const protectedPresetIds = [...new Set(decodedRecords
    .filter((record) => record.identityMode === 'stable-id')
    .map((record) => record.preset.id))];
  for (const record of decodedRecords) {
    let index;
    try { index = mergeRecordTargetIndex(record, consolidated); }
    catch (error) {
      issues.push(mergeIssue(error, record));
      continue;
    }
    if (index >= 0) {
      if (presetsEqual(consolidated[index].preset, record.preset)) selectedSameIndexes.add(index);
      else selectedConflictIndexes.add(index);
      consolidated[index] = record;
    } else consolidated.push(record);
  }
  throwPortablePresetIssues(issues);

  const incoming = [];
  const newItems = [];
  const conflictItems = new Map();
  const sameItems = new Map();
  const protectedIds = new Set(protectedPresetIds);
  const currentRecords = currentPresets.map(asRecord).map((record) => (
    protectedIds.has(record.preset?.id)
      ? { ...record, identityMode: 'stable-id' }
      : record
  ));
  consolidated.forEach((record, index) => {
    if (selectedConflictIndexes.has(index)) {
      conflictItems.set(index, { record, suffix: '（所选文件中有不同版本）' });
    }
    if (selectedSameIndexes.has(index)) sameItems.set(index, { record });
    let currentIndex;
    try { currentIndex = mergeRecordTargetIndex(record, currentRecords); }
    catch (error) {
      issues.push(mergeIssue(error, record));
      return;
    }
    const current = currentIndex >= 0 ? currentRecords[currentIndex].preset : null;
    if (!current) {
      newItems.push({ record });
      incoming.push(record);
    } else if (presetsEqual(current, record.preset)) {
      sameItems.set(index, { record });
    } else {
      if (!conflictItems.has(index)) conflictItems.set(index, { record });
      incoming.push(record);
    }
  });
  throwPortablePresetIssues(issues);

  const preferredRecord = [...decodedRecords].reverse().find((record) => (
    typeof record.preferredActivePresetId === 'string' && record.preferredActivePresetId
  ));
  const preferredPresetId = preferredRecord?.preferredActivePresetId ?? null;
  if (incoming.length) projectPortablePresetImport(currentPresets, incoming, {
    preferredPresetId,
    protectedPresetIds,
  });
  return {
    conflictNames: summaryLabels([...conflictItems.values()]),
    incoming,
    newNames: summaryLabels(newItems),
    preferredPresetId,
    protectedPresetIds,
    sameNames: summaryLabels([...sameItems.values()]),
  };
}
