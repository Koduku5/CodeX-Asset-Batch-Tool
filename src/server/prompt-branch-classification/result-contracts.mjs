import { makeImageQueueClassificationBinding } from '../../../engine/scripts/lib/image_queue_item_builder.mjs';

import { exactKeys } from './contracts.mjs';

export const validatePlaceholderValues = ({ assignment, item, fail }) => {
  const rawValues = assignment.placeholderValues ?? [];
  if (rawValues.length !== item.placeholderPlan.length) {
    fail('INVALID_CLASSIFICATION_RESULT', `提示词分支分类为 ${assignment.key} 返回的 Prompt 占位符数量无效`);
  }
  const expected = new Set(item.placeholderPlan.map((entry) => (
    `${entry.field}\u0000${entry.occurrence}\u0000${entry.marker}`
  )));
  const seen = new Set();
  return rawValues.map((value) => {
    if (!exactKeys(value, ['field', 'occurrence', 'marker', 'value'])
      || typeof value.field !== 'string'
      || !Number.isSafeInteger(value.occurrence)
      || typeof value.marker !== 'string'
      || typeof value.value !== 'string') {
      fail('INVALID_CLASSIFICATION_RESULT', `提示词分支分类为 ${assignment.key} 返回的 Prompt 占位符结构无效`);
    }
    const field = value.field.trim();
    const marker = value.marker.trim();
    const key = `${field}\u0000${value.occurrence}\u0000${marker}`;
    if (!expected.has(key) || seen.has(key)
      || !value.value.trim() || value.value.length > 32767
      || /【(?:由agent 具体判断说明：|由 Agent )/u.test(value.value)) {
      fail('INVALID_CLASSIFICATION_RESULT', `提示词分支分类为 ${assignment.key} 返回了未授权或无效的 Prompt 填充值`);
    }
    seen.add(key);
    return Object.freeze({
      field,
      occurrence: value.occurrence,
      marker,
      value: value.value.trim()
    });
  });
};

export const makeClassificationMatching = ({ base, items, classificationFailures, catalogApi }) => ({
  version: 3,
  catalogFingerprint: catalogApi.catalogFingerprint,
  conditionRegistryFingerprint: catalogApi.conditionRegistryFingerprint,
  binding: makeImageQueueClassificationBinding({
    candidateSnapshot: base.candidateSnapshot,
    activeScope: { ...base.scope, version: 2 }
  }),
  items: Object.fromEntries(Object.entries(items).map(([key, item]) => [key, {
    selectedConditionModuleIds: item.selectedConditionModuleIds,
    placeholderValues: item.placeholderValues
  }])),
  classificationFailures: classificationFailures.map((failure) => ({ ...failure }))
});

export const validateClassificationPageResult = ({ value, validateAssignments, page, fail }) => {
  if (!exactKeys(value, ['completed', 'action', 'summary', 'assignments'])
    || value.completed !== true
    || value.action !== 'classify-prompt-branches'
    || typeof value.summary !== 'string'
    || !value.summary.trim()
    || value.summary.length > 240) {
    fail('INVALID_CLASSIFICATION_RESULT', '提示词分支分类回执结构无效');
  }
  return validateAssignments(page, value.assignments);
};
