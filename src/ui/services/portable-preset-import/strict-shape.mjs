import { portablePresetIssue } from './issues.mjs';

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const STABLE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/u;

export function createShapeInspector(context, issues) {
  const add = (code, path, message) => issues.push(portablePresetIssue({ ...context, code, path, message }));
  const exactObject = (value, required, optional, path) => {
    if (!isRecord(value)) {
      add('INVALID_OBJECT', path, '必须是 JSON 对象');
      return false;
    }
    const allowed = new Set([...required, ...optional]);
    for (const key of Object.keys(value)) {
      if (!allowed.has(key)) add('UNKNOWN_FIELD', `${path}.${key}`, `未知字段 ${key}`);
    }
    for (const key of required) {
      if (!own(value, key)) add('MISSING_FIELD', `${path}.${key}`, `缺少必需字段 ${key}`);
    }
    return required.every((key) => own(value, key))
      && Object.keys(value).every((key) => allowed.has(key));
  };
  return { add, exactObject };
}

const checkStringArray = (value, path, add) => {
  if (!Array.isArray(value)) return add('INVALID_FIELD_TYPE', path, '必须是字符串数组');
  const seen = new Set();
  value.forEach((entry, index) => {
    if (typeof entry !== 'string' || !entry.trim() || entry !== entry.trim()) add('INVALID_STRING_VALUE', `${path}[${index}]`, '必须是不含首尾空白的非空字符串');
    else if (seen.has(entry)) add('DUPLICATE_STRING_VALUE', `${path}[${index}]`, `重复值 ${entry}`);
    else seen.add(entry);
  });
};

function inspectOrigin(origin, path, inspector) {
  const { add, exactObject } = inspector;
  if (!isRecord(origin)) return add('INVALID_OBJECT', path, '来源元数据必须是 JSON 对象');
  if (own(origin, 'kind') && (typeof origin.kind !== 'string' || !origin.kind.trim())) {
    add('INVALID_FIELD_TYPE', `${path}.kind`, '必须是非空字符串');
  }
  for (const key of ['presetId', 'sourcePresetId', 'sourceModuleId', 'mergeStatus', 'updateOf']) {
    if (own(origin, key) && (typeof origin[key] !== 'string' || !origin[key].trim())) add('INVALID_FIELD_TYPE', `${path}.${key}`, '必须是非空字符串');
  }
  if (own(origin, 'reviewRequired') && typeof origin.reviewRequired !== 'boolean') add('INVALID_FIELD_TYPE', `${path}.reviewRequired`, '必须是布尔值');
  if (own(origin, 'variantCount') && (!Number.isSafeInteger(origin.variantCount) || origin.variantCount < 1)) add('INVALID_FIELD_TYPE', `${path}.variantCount`, '必须是大于等于 1 的安全整数');
  if (own(origin, 'baseModuleId') && origin.baseModuleId !== null && typeof origin.baseModuleId !== 'string') add('INVALID_FIELD_TYPE', `${path}.baseModuleId`, '必须是字符串或 null');
  if (own(origin, 'customTargetFields')) checkStringArray(origin.customTargetFields, `${path}.customTargetFields`, add);
  if (own(origin, 'sources')) {
    if (!Array.isArray(origin.sources)) add('INVALID_FIELD_TYPE', `${path}.sources`, '必须是数组');
    else origin.sources.forEach((source, index) => {
      const sourcePath = `${path}.sources[${index}]`;
      if (!exactObject(source, ['sourceId', 'sourceName'], [], sourcePath)) return;
      for (const key of ['sourceId', 'sourceName']) {
        if (typeof source[key] !== 'string') add('INVALID_FIELD_TYPE', `${sourcePath}.${key}`, '必须是字符串');
      }
    });
  }
}

function inspectTemplateBinding(binding, path, inspector) {
  const { add, exactObject } = inspector;
  if (!exactObject(binding, ['presetId', 'customTargetFields', 'scopes'], [], path)) return;
  if (typeof binding.presetId !== 'string') add('INVALID_FIELD_TYPE', `${path}.presetId`, '必须是字符串');
  checkStringArray(binding.customTargetFields, `${path}.customTargetFields`, add);
  if (!Array.isArray(binding.scopes)) return add('INVALID_FIELD_TYPE', `${path}.scopes`, '必须是数组');
  binding.scopes.forEach((scope, index) => {
    const scopePath = `${path}.scopes[${index}]`;
    if (!exactObject(scope, ['style', 'asset', 'referenceMode', 'customFieldLabels', 'schemaFingerprint'], [], scopePath)) return;
    for (const key of ['style', 'asset', 'referenceMode', 'schemaFingerprint']) {
      if (typeof scope[key] !== 'string') add('INVALID_FIELD_TYPE', `${scopePath}.${key}`, '必须是字符串');
    }
    checkStringArray(scope.customFieldLabels, `${scopePath}.customFieldLabels`, add);
  });
}

function inspectOperation(operation, path, inspector) {
  const { add, exactObject } = inspector;
  if (!isRecord(operation)) return add('INVALID_OBJECT', path, '操作必须是 JSON 对象');
  const op = operation.op;
  if (op === 'replaceWith') {
    exactObject(operation, ['op', 'routeId'], [], path);
    if (typeof operation.routeId !== 'string') add('INVALID_FIELD_TYPE', `${path}.routeId`, '必须是字符串');
    return;
  }
  const hasValue = own(operation, 'value');
  const hasPhrases = own(operation, 'phrases');
  const payload = hasPhrases && !hasValue ? 'phrases' : 'value';
  exactObject(operation, ['op', 'field', payload], [], path);
  if (hasValue === hasPhrases) add('INVALID_OPERATION_PAYLOAD', path, '必须且只能提供 value 或 phrases');
  if (typeof operation.op !== 'string') add('INVALID_FIELD_TYPE', `${path}.op`, '必须是字符串');
  if (typeof operation.field !== 'string') add('INVALID_FIELD_TYPE', `${path}.field`, '必须是字符串');
  if (hasValue && typeof operation.value !== 'string') add('INVALID_FIELD_TYPE', `${path}.value`, '必须是字符串');
  if (!hasPhrases) return;
  if (!Array.isArray(operation.phrases)) return add('INVALID_FIELD_TYPE', `${path}.phrases`, '必须是数组');
  if (!['append', 'prepend'].includes(operation.op)) add('INVALID_PHRASE_OPERATION', `${path}.op`, '只有 append/prepend 支持短语标签');
  if (!operation.phrases.length) add('EMPTY_PHRASES', `${path}.phrases`, '短语标签数组不能为空');
  const phraseIds = new Set();
  operation.phrases.forEach((phrase, index) => {
    const phrasePath = `${path}.phrases[${index}]`;
    if (!exactObject(phrase, ['phraseId', 'value'], [], phrasePath)) return;
    if (typeof phrase.phraseId !== 'string' || !phrase.phraseId.trim()) add('INVALID_PHRASE_ID', `${phrasePath}.phraseId`, '必须是非空字符串');
    else if (phraseIds.has(phrase.phraseId)) add('DUPLICATE_PHRASE_ID', `${phrasePath}.phraseId`, `短语标签 ${phrase.phraseId} 重复`);
    else phraseIds.add(phrase.phraseId);
    if (typeof phrase.value !== 'string' || !phrase.value.trim()) add('INVALID_PHRASE_VALUE', `${phrasePath}.value`, '必须是非空字符串');
  });
}

export function inspectPortableModules(modules, basePath, inspector) {
  const { add, exactObject } = inspector;
  if (!Array.isArray(modules)) return add('INVALID_FIELD_TYPE', basePath, '必须是数组');
  modules.forEach((module, index) => {
    const path = `${basePath}[${index}]`;
    if (!exactObject(module, ['id', 'displayName', 'family', 'revision', 'scope', 'classifier', 'operations', 'tests', 'origin'], ['templateBinding'], path)) return;
    if (typeof module.id !== 'string' || !STABLE_ID_PATTERN.test(module.id)) add('INVALID_MODULE_ID', `${path}.id`, '必须是稳定分支 ID');
    if (typeof module.displayName !== 'string' || !module.displayName.trim()) add('INVALID_MODULE_NAME', `${path}.displayName`, '必须是非空字符串');
    if (typeof module.family !== 'string' || !STABLE_ID_PATTERN.test(module.family)) add('INVALID_MODULE_FAMILY', `${path}.family`, '必须是稳定 family ID');
    if (!Number.isSafeInteger(module.revision) || module.revision < 1) add('INVALID_MODULE_REVISION', `${path}.revision`, '必须是大于等于 1 的安全整数');
    if (exactObject(module.scope, ['styles', 'assets', 'referenceModes'], [], `${path}.scope`)) {
      for (const key of ['styles', 'assets', 'referenceModes']) checkStringArray(module.scope[key], `${path}.scope.${key}`, add);
    }
    if (exactObject(module.classifier, ['definition', 'selectionPolicy', 'controlDimensions', 'tieBreak', 'noDefault'], [], `${path}.classifier`)) {
      for (const key of ['definition', 'selectionPolicy', 'tieBreak']) {
        if (typeof module.classifier[key] !== 'string') add('INVALID_FIELD_TYPE', `${path}.classifier.${key}`, '必须是字符串');
      }
      if (typeof module.classifier.noDefault !== 'boolean') add('INVALID_FIELD_TYPE', `${path}.classifier.noDefault`, '必须是布尔值');
      checkStringArray(module.classifier.controlDimensions, `${path}.classifier.controlDimensions`, add);
    }
    if (!Array.isArray(module.operations)) add('INVALID_FIELD_TYPE', `${path}.operations`, '必须是数组');
    else module.operations.forEach((operation, operationIndex) => inspectOperation(operation, `${path}.operations[${operationIndex}]`, inspector));
    if (!Array.isArray(module.tests)) add('INVALID_FIELD_TYPE', `${path}.tests`, '必须是数组');
    else module.tests.forEach((entry, testIndex) => {
      const testPath = `${path}.tests[${testIndex}]`;
      if (!exactObject(entry, ['id', 'assetId', 'style', 'asset', 'productionNotes', 'expectedConditionId'], [], testPath)) return;
      for (const key of ['id', 'assetId', 'style', 'asset', 'productionNotes', 'expectedConditionId']) {
        if (typeof entry[key] !== 'string') add('INVALID_FIELD_TYPE', `${testPath}.${key}`, '必须是字符串');
      }
      if (typeof entry.id === 'string' && !entry.id.trim()) add('INVALID_TEST_ID', `${testPath}.id`, '测试 ID 不能为空');
      if (typeof entry.productionNotes === 'string' && !entry.productionNotes.trim()) add('INVALID_TEST_NOTES', `${testPath}.productionNotes`, '制作说明不能为空');
    });
    inspectOrigin(module.origin, `${path}.origin`, inspector);
    if (own(module, 'templateBinding')) inspectTemplateBinding(module.templateBinding, `${path}.templateBinding`, inspector);
  });
}

export function inspectPortableTemplates(templates, basePath, inspector) {
  const { add, exactObject } = inspector;
  if (!isRecord(templates)) return add('INVALID_FIELD_TYPE', basePath, '必须是 JSON 对象');
  for (const [key, draft] of Object.entries(templates)) {
    const path = `${basePath}.${key}`;
    if (!exactObject(draft, ['promptFields', 'updatedAt'], [], path)) continue;
    if (typeof draft.updatedAt !== 'string') add('INVALID_FIELD_TYPE', `${path}.updatedAt`, '必须是字符串');
    if (!Array.isArray(draft.promptFields)) add('INVALID_FIELD_TYPE', `${path}.promptFields`, '必须是数组');
    else draft.promptFields.forEach((field, index) => {
      const fieldPath = `${path}.promptFields[${index}]`;
      if (!exactObject(field, ['label', 'value'], [], fieldPath)) return;
      for (const key of ['label', 'value']) {
        if (typeof field[key] !== 'string') add('INVALID_FIELD_TYPE', `${fieldPath}.${key}`, '必须是字符串');
      }
    });
  }
}

export { isRecord };
