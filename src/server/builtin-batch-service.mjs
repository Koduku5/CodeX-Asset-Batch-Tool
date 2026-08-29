import { randomUUID } from 'node:crypto';
import { link, lstat, mkdir, open, readFile, realpath, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { writeJsonFileAtomic } from './storage/atomic-json-file.mjs';
import {
  ProjectStorageLayoutError,
  resolveProjectScreenplayRoot,
  resolveProjectStorageOwnerRoot
} from './project-storage/layout.mjs';
import { screenplayStoragePaths } from '../../engine/scripts/lib/project-storage-layout.mjs';
import { canonicalSha256 } from '../../engine/scripts/lib/pipeline_runtime.mjs';
import {
  readFrozenCandidateSnapshot,
  validateFrozenCandidateSnapshot
} from '../../engine/scripts/lib/image_queue_candidate_snapshot.mjs';
import { createPromptBranchClassificationSession } from './prompt-branch-classification.mjs';
import { builtinPresetSummary } from './builtin-batch/preset-summary.mjs';
import { createClassificationCacheActions } from './builtin-batch/classification-cache.mjs';
import { freezeBuiltinGenerationCandidates } from './builtin-batch/candidate-freeze.mjs';
import { selectLazyClassificationScope } from './prompt-branch-classification/lazy-scope.mjs';

export const BUILTIN_BATCH_REQUEST_VERSION = 3;
export const BUILTIN_BATCH_DRAFT_VERSION = 1;
const STYLE_IDS = Object.freeze(['anime', 'cg', 'live-action']);
const SHEET_NAMES = Object.freeze(['角色', '生物', '群演', '场景', '道具']);
const MAX_GENERATION_LIMIT = 100_000;
const MAX_REBUILD_DECISION_BYTES = 4 * 1024;
const DIRECTORY_SYNC_UNSUPPORTED_CODES = new Set([
  'EACCES', 'EBADF', 'EINVAL', 'EISDIR', 'ENOTSUP', 'EPERM'
]);
const validGenerationLimit = (value) => Number.isSafeInteger(value)
  && value >= 0 && value <= MAX_GENERATION_LIMIT;

const syncParentDirectory = async (target) => {
  let handle = null;
  try {
    handle = await open(dirname(target), 'r');
    await handle.sync();
    return true;
  } catch (error) {
    if (process.platform === 'win32'
      || DIRECTORY_SYNC_UNSUPPORTED_CODES.has(error?.code)) return false;
    throw error;
  } finally {
    await handle?.close().catch(() => {});
  }
};
const COMPLETION_POLICIES = new Set(['incremental', 'rebuild']);
const REFERENCE_MODE_MAP = Object.freeze({
  style: 'style',
  'visual-consistency': 'visual_consistency',
  visual_consistency: 'visual_consistency',
  custom: 'custom'
});
const STYLE_SET = new Set(STYLE_IDS);
const SHEET_SET = new Set(SHEET_NAMES);
const PROMPT_PRESET_ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/u;
const CORE_PROMPT_FIELD_LABELS = new Set([
  'Use case', 'Input images', 'Asset type', 'Primary request', 'Scene/backdrop',
  'Style/medium', 'Composition/framing', 'Lighting/mood', 'Color/tonality',
  'Materials/textures', 'Constraints', 'Avoid'
]);
const NORMALIZED_CORE_PROMPT_FIELD_LABELS = new Set(
  [...CORE_PROMPT_FIELD_LABELS].map((label) => label.toLocaleLowerCase('zh-CN'))
);
const MAX_CUSTOM_PROMPT_FIELDS = 24;
const MAX_BATCH_DRAFT_FIELD_LENGTH = 64 * 1024;
const BATCH_DRAFT_FILENAME = 'prompt-studio-batch-drafts.v1.json';
const PENDING_PRESET_FILENAME = 'builtin-prompt-preset.pending.v1.json';
const SEALED_REBUILD_PRESET_DIRECTORY = 'pending-rebuild-presets';
const SEALED_REBUILD_PRESET_VERSION = 1;
const MAX_SEALED_REBUILD_PRESET_BYTES = 2 * 1024 * 1024;
const BUILTIN_RUN_ID_PATTERN = /^builtin-run-[a-f0-9]{32}$/u;
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const SEALED_REBUILD_PRESET_KEYS = Object.freeze([
  'version', 'pendingRunId', 'createdAt', 'batchFingerprint', 'preset'
]);
const REBUILD_DECISION_KEYS = Object.freeze([
  'version', 'pendingRunId', 'decision', 'createdAt'
]);

export class BuiltinBatchServiceError extends Error {
  constructor(code, message, { status = 400, cause = null } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'BuiltinBatchServiceError';
    this.code = code;
    this.status = status;
  }
}

const fail = (code, message, options) => {
  throw new BuiltinBatchServiceError(code, message, options);
};

const exactKeys = (value, expected) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join('\0') === [...expected].sort().join('\0');

const canonicalTime = (value) => typeof value === 'string'
  && Number.isFinite(Date.parse(value))
  && new Date(value).toISOString() === value;

const deepFreeze = (value) => {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const entry of Object.values(value)) deepFreeze(entry);
  return Object.freeze(value);
};

const cloneFrozen = (value) => deepFreeze(structuredClone(value));

const hasPromptOverrideKeys = (value) => exactKeys(value, ['routeMode', 'promptText'])
  || exactKeys(value, ['routeMode', 'promptText', 'customFieldLabels']);

const normalizeCustomFieldLabels = (value, sheetName) => {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_CUSTOM_PROMPT_FIELDS) {
    fail('INVALID_PROMPT_OVERRIDE', `${sheetName} 的自定义提示词字段无效`);
  }
  const labels = value.map((label) => typeof label === 'string' ? label.trim() : '');
  const normalized = labels.map((label) => label.toLocaleLowerCase('zh-CN'));
  if (
    labels.some((label, index) => !label || label !== value[index] || label.length > 80 || /[:\r\n]/u.test(label) || NORMALIZED_CORE_PROMPT_FIELD_LABELS.has(normalized[index]))
    || new Set(normalized).size !== labels.length
  ) {
    fail('INVALID_PROMPT_OVERRIDE', `${sheetName} 的自定义提示词字段名称无效或重复`);
  }
  return labels;
};

const isInside = (root, target, { allowRoot = false } = {}) => {
  const offset = relative(root, target);
  if (!offset) return allowRoot;
  return offset !== '..' && !offset.startsWith(`..${sep}`) && !isAbsolute(offset);
};

const rootFromResolution = (value) => {
  const candidate = typeof value === 'string' ? value : value?.rootPath;
  if (typeof candidate !== 'string' || !isAbsolute(candidate)) fail('PROJECT_ROOT_UNAVAILABLE', '无法解析项目运行目录', { status: 503 });
  return resolve(candidate);
};

const canonicalProjectRoot = async (candidate) => {
  try {
    const info = await lstat(candidate);
    const canonical = await realpath(candidate);
    if (!info.isDirectory() || info.isSymbolicLink()) fail('PROJECT_ROOT_UNSAFE', '项目运行目录不安全', { status: 409 });
    return canonical;
  } catch (error) {
    if (error instanceof BuiltinBatchServiceError) throw error;
    fail('PROJECT_ROOT_UNAVAILABLE', '项目运行目录不可用', { status: 503, cause: error });
  }
};

const safeProjectDirectory = async (projectRoot, owner, { create, label }) => {
  try {
    return await resolveProjectStorageOwnerRoot(projectRoot, owner, { create });
  } catch (error) {
    if (error instanceof ProjectStorageLayoutError && error.code === 'PROJECT_STORAGE_UNSAFE') {
      fail('PROJECT_ROOT_UNSAFE', `${label}目录不安全`, { status: 409, cause: error });
    }
    fail('PROJECT_ROOT_UNAVAILABLE', `${label}目录不可用`, { status: 503, cause: error });
  }
};

const safeChildDirectory = async (projectRoot, parent, name, { create, label }) => {
  const target = join(parent, name);
  if (!isInside(projectRoot, target)) {
    fail('PROJECT_ROOT_UNSAFE', `${label}路径不安全`, { status: 409 });
  }
  let info;
  try {
    info = await lstat(target);
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      fail('PROJECT_ROOT_UNAVAILABLE', `${label}目录不可用`, { status: 503, cause: error });
    }
    if (!create) return null;
    try {
      await mkdir(target);
      info = await lstat(target);
    } catch (createError) {
      fail('PROJECT_ROOT_UNAVAILABLE', `${label}目录无法创建`, {
        status: 503,
        cause: createError
      });
    }
  }
  if (!info?.isDirectory() || info.isSymbolicLink()) {
    fail('PROJECT_ROOT_UNSAFE', `${label}目录不安全`, { status: 409 });
  }
  try {
    const canonical = await realpath(target);
    if (!isInside(projectRoot, canonical) || canonical !== target) {
      fail('PROJECT_ROOT_UNSAFE', `${label}目录身份不一致`, { status: 409 });
    }
    return canonical;
  } catch (error) {
    if (error instanceof BuiltinBatchServiceError) throw error;
    fail('PROJECT_ROOT_UNAVAILABLE', `${label}目录无法解析`, { status: 503, cause: error });
  }
};

const sealedRebuildPresetTarget = (root, pendingRunId) => {
  if (typeof pendingRunId !== 'string' || !BUILTIN_RUN_ID_PATTERN.test(pendingRunId)) {
    fail('INVALID_PENDING_RUN_ID', '待自动重建 runId 无效');
  }
  return join(root, `${pendingRunId}.v1.json`);
};

const rebuildPresetFingerprints = (preset) => Object.freeze({
  batchFingerprint: canonicalSha256(preset),
  basePromptFingerprint: canonicalSha256({
    promptPresetId: preset.promptPresetId,
    catalogFingerprint: preset.catalogFingerprint,
    routeFingerprintsBySheet: preset.routeFingerprintsBySheet,
    promptOverridesBySheet: preset.promptOverridesBySheet,
    customFieldSchemaFingerprintsBySheet: preset.customFieldSchemaFingerprintsBySheet
  }),
  styleFingerprint: canonicalSha256({ styleId: preset.styleId }),
  referenceFingerprint: canonicalSha256({
    referencesBySheet: preset.referencesBySheet,
    referenceModeBySheet: preset.referenceModeBySheet
  })
});

const validateFullSheetObject = (value, label) => {
  if (!exactKeys(value, SHEET_NAMES)) fail('INVALID_BATCH_REQUEST', `${label} 必须完整包含角色、生物、群演、场景、道具`);
  return value;
};

const normalizeEnabledSheets = (value) => {
  if (!Array.isArray(value) || !value.length || new Set(value).size !== value.length || value.some((sheet) => !SHEET_SET.has(sheet))) {
    fail('INVALID_ENABLED_SHEETS', '本次生成类别无效');
  }
  const ordered = SHEET_NAMES.filter((sheet) => value.includes(sheet));
  if (ordered.join('\0') !== value.join('\0')) fail('INVALID_ENABLED_SHEETS', '本次生成类别必须按角色、生物、群演、场景、道具排序');
  return ordered;
};

const normalizeRequest = (value) => {
  const legacy = value?.version === 1;
  const v2 = value?.version === 2;
  if (!(legacy
    ? exactKeys(value, [
      'version', 'promptPresetId', 'styleId', 'generationLimit', 'enabledSheets', 'referenceModeBySheet',
      'referenceIdsBySheet', 'promptOverridesBySheet'
    ])
    : v2 ? exactKeys(value, [
    'version', 'promptPresetId', 'styleId', 'generationLimit', 'enabledSheets', 'referenceModeBySheet',
    'referenceIdsBySheet', 'promptOverridesBySheet', 'builtinConcurrency'
  ]) : exactKeys(value, [
    'version', 'completionPolicy', 'promptPresetId', 'styleId', 'generationLimit', 'enabledSheets',
    'referenceModeBySheet', 'referenceIdsBySheet', 'promptOverridesBySheet', 'builtinConcurrency'
  ]))) fail('INVALID_BATCH_REQUEST', '批次配置字段不完整或包含未知字段');
  if (![1, 2, BUILTIN_BATCH_REQUEST_VERSION].includes(value.version)) fail('INVALID_BATCH_VERSION', '批次请求版本不受支持');
  const completionPolicy = value.version === BUILTIN_BATCH_REQUEST_VERSION
    ? value.completionPolicy
    : 'incremental';
  if (!COMPLETION_POLICIES.has(completionPolicy)) {
    fail('INVALID_COMPLETION_POLICY', '批次生成策略无效');
  }
  if (typeof value.promptPresetId !== 'string' || value.promptPresetId.length > 160 || !PROMPT_PRESET_ID_PATTERN.test(value.promptPresetId)) {
    fail('INVALID_PROMPT_PRESET', '提示词预设 ID 无效');
  }
  if (!STYLE_SET.has(value.styleId)) fail('INVALID_BATCH_STYLE', '制作风格无效');
  if (!validGenerationLimit(value.generationLimit)) {
    fail('INVALID_GENERATION_LIMIT', `本次出图数量必须为 0（全部）或 1 至 ${MAX_GENERATION_LIMIT} 的整数`);
  }
  const builtinConcurrency = legacy ? 3 : value.builtinConcurrency;
  if (!Number.isInteger(builtinConcurrency) || builtinConcurrency < 1 || builtinConcurrency > 4) {
    fail('INVALID_BUILTIN_CONCURRENCY', '内置 ImageGen 并发必须为 1 至 4');
  }
  const enabledSheets = normalizeEnabledSheets(value.enabledSheets);
  validateFullSheetObject(value.referenceModeBySheet, '参考图方式');
  validateFullSheetObject(value.referenceIdsBySheet, '参考图选择');
  validateFullSheetObject(value.promptOverridesBySheet, '提示词覆盖');
  const referenceModeBySheet = {};
  const referenceIdsBySheet = {};
  const promptOverridesBySheet = {};
  for (const sheetName of SHEET_NAMES) {
    const rawMode = value.referenceModeBySheet[sheetName];
    const mode = REFERENCE_MODE_MAP[rawMode];
    if (!mode) fail('INVALID_REFERENCE_MODE', `${sheetName} 的参考图方式无效`);
    referenceModeBySheet[sheetName] = mode;
    const ids = value.referenceIdsBySheet[sheetName];
    if (!Array.isArray(ids) || ids.length > 16 || new Set(ids).size !== ids.length || ids.some((id) => typeof id !== 'string' || !/^ref-[a-f0-9]{64}$/u.test(id))) {
      fail('INVALID_REFERENCE_SELECTION', `${sheetName} 的参考图选择无效`);
    }
    referenceIdsBySheet[sheetName] = [...ids];
    const override = value.promptOverridesBySheet[sheetName];
    if (override === null) {
      promptOverridesBySheet[sheetName] = null;
    } else {
      if (!hasPromptOverrideKeys(override) || !['default', 'reference'].includes(override.routeMode) || typeof override.promptText !== 'string' || override.promptText.length > 128 * 1024) {
        fail('INVALID_PROMPT_OVERRIDE', `${sheetName} 的提示词覆盖无效`);
      }
      const customFieldLabels = normalizeCustomFieldLabels(override.customFieldLabels, sheetName);
      promptOverridesBySheet[sheetName] = {
        routeMode: override.routeMode,
        promptText: override.promptText,
        ...(customFieldLabels.length ? { customFieldLabels } : {})
      };
    }
  }
  return {
    completionPolicy,
    promptPresetId: value.promptPresetId,
    styleId: value.styleId,
    generationLimit: value.generationLimit,
    builtinConcurrency,
    enabledSheets,
    referenceModeBySheet,
    referenceIdsBySheet,
    promptOverridesBySheet
  };
};

const normalizeDraftCustomFields = (value) => {
  if (!exactKeys(value, SHEET_NAMES)) {
    fail('INVALID_BATCH_DRAFT', '批次自定义字段必须完整包含角色、生物、群演、场景、道具');
  }
  return Object.fromEntries(SHEET_NAMES.map((sheetName) => {
    const fields = value[sheetName];
    if (!exactKeys(fields, ['inputImages', 'primaryRequest'])
      || typeof fields.inputImages !== 'string'
      || typeof fields.primaryRequest !== 'string'
      || fields.inputImages.length > MAX_BATCH_DRAFT_FIELD_LENGTH
      || fields.primaryRequest.length > MAX_BATCH_DRAFT_FIELD_LENGTH) {
      fail('INVALID_BATCH_DRAFT', `${sheetName} 的批次自定义字段无效`);
    }
    return [sheetName, { inputImages: fields.inputImages, primaryRequest: fields.primaryRequest }];
  }));
};

const normalizeDraftRequest = (value) => {
  if (!exactKeys(value, ['version', 'styleId', 'customFieldsBySheet'])
    || value.version !== BUILTIN_BATCH_DRAFT_VERSION
    || !STYLE_SET.has(value.styleId)) {
    fail('INVALID_BATCH_DRAFT', '批次草稿格式无效');
  }
  return {
    version: BUILTIN_BATCH_DRAFT_VERSION,
    styleId: value.styleId,
    customFieldsBySheet: normalizeDraftCustomFields(value.customFieldsBySheet)
  };
};

const normalizeDraftFile = (value) => {
  if (!exactKeys(value, ['version', 'updatedAt', 'styles'])
    || value.version !== BUILTIN_BATCH_DRAFT_VERSION
    || typeof value.updatedAt !== 'string'
    || !Number.isFinite(Date.parse(value.updatedAt))
    || !value.styles
    || typeof value.styles !== 'object'
    || Array.isArray(value.styles)
    || Object.keys(value.styles).some((styleId) => !STYLE_SET.has(styleId))) {
    fail('INVALID_BATCH_DRAFT_FILE', '项目批次草稿文件无效', { status: 409 });
  }
  return {
    version: BUILTIN_BATCH_DRAFT_VERSION,
    updatedAt: value.updatedAt,
    styles: Object.fromEntries(Object.entries(value.styles).map(([styleId, fields]) => [styleId, normalizeDraftCustomFields(fields)]))
  };
};

const renderFields = (fields) => fields.map(({ label, value }) => `${label}: ${String(value ?? '')}`).join('\n');

const publicPresetSummary = (preset, referenceEntries = []) => builtinPresetSummary({
  preset,
  referenceEntries,
  sheetNames: SHEET_NAMES
});

export function createBuiltinBatchService({
  resolveProjectRoot,
  materializeProjectRuntime,
  referenceStore,
  getCatalog,
  getPipelineRuntime,
  makeCatalogFingerprint,
  resolvePromptTemplate,
  compileLegacyDefinition,
  createClassificationSession = createPromptBranchClassificationSession,
  freezeCandidateSnapshot = freezeBuiltinGenerationCandidates,
  readCandidateSnapshot = readFrozenCandidateSnapshot,
  selectClassificationScope = selectLazyClassificationScope,
  clock = () => new Date()
} = {}) {
  for (const [name, fn] of Object.entries({
    resolveProjectRoot, materializeProjectRuntime, getCatalog, getPipelineRuntime,
    makeCatalogFingerprint, resolvePromptTemplate, compileLegacyDefinition,
    createClassificationSession, freezeCandidateSnapshot, readCandidateSnapshot,
    selectClassificationScope
  })) {
    if (typeof fn !== 'function') throw new TypeError(`${name} must be a function`);
  }
  if (!referenceStore || typeof referenceStore.listImages !== 'function') throw new TypeError('referenceStore is required');
  const writes = new Map();
  const withProjectWrite = async (projectId, operation) => {
    const prior = writes.get(projectId) || Promise.resolve();
    const current = prior.catch(() => {}).then(operation);
    writes.set(projectId, current);
    try { return await current; } finally { if (writes.get(projectId) === current) writes.delete(projectId); }
  };

  const savePreset = ({ projectId, configuration, activation = 'active' }) => withProjectWrite(projectId, async () => {
    if (!['active', 'pending'].includes(activation)) {
      fail('INVALID_PRESET_ACTIVATION', '批次预设激活方式无效');
    }
    const request = normalizeRequest(configuration);
    await materializeProjectRuntime({ projectId });
    const projectRoot = await canonicalProjectRoot(rootFromResolution(await resolveProjectRoot(projectId)));
    const cacheRoot = await resolveProjectScreenplayRoot(projectRoot, { create: true });
    if (!isInside(projectRoot, cacheRoot)) fail('PROJECT_ROOT_UNSAFE', '项目 Cache 路径不安全', { status: 409 });
    await mkdir(cacheRoot, { recursive: true });
    const [catalog, runtime, referenceEntries] = await Promise.all([
      getCatalog(),
      getPipelineRuntime(),
      referenceStore.listImages({ projectId, styleId: request.styleId })
    ]);
    const referencesById = new Map(referenceEntries.map((entry) => [entry.referenceId, entry]));
    const referencesBySheet = {};
    for (const sheetName of SHEET_NAMES) {
      referencesBySheet[sheetName] = request.referenceIdsBySheet[sheetName].map((referenceId) => {
        const entry = referencesById.get(referenceId);
        if (!entry || entry.sheetName !== sheetName || entry.styleId !== request.styleId) {
          fail('REFERENCE_SELECTION_MISMATCH', `${sheetName} 中包含不属于当前风格或类别的参考图`, { status: 409 });
        }
        return { path: entry.path, sourceName: entry.sourceName, size: entry.size, sha256: entry.sha256 };
      });
      if (request.referenceModeBySheet[sheetName] === 'visual_consistency' && referencesBySheet[sheetName].length < 2) {
        fail('INSUFFICIENT_REFERENCE_IMAGES', `${sheetName} 使用视觉风格统一时至少需要两张参考图`);
      }
    }
    const promptOverridesBySheet = {};
    for (const sheetName of SHEET_NAMES) {
      const count = referencesBySheet[sheetName].length;
      const routeMode = count > 0 ? 'reference' : 'default';
      const selectedOverride = request.promptOverridesBySheet[sheetName];
      if (selectedOverride !== null && selectedOverride.routeMode !== routeMode) {
        fail('PROMPT_OVERRIDE_MODE_MISMATCH', `${sheetName} 的提示词覆盖与当前参考图状态不一致`);
      }
      if (selectedOverride !== null) {
        promptOverridesBySheet[sheetName] = selectedOverride;
        continue;
      }
      const resolved = resolvePromptTemplate(catalog, {
        style: request.styleId,
        asset: sheetName,
        referenceMode: count > 0 ? request.referenceModeBySheet[sheetName].replaceAll('_', '-') : 'none',
        referenceCount: count
      });
      promptOverridesBySheet[sheetName] = { routeMode, promptText: renderFields(resolved.promptFields) };
    }
    const base = {
      completionPolicy: request.completionPolicy,
      promptPresetId: request.promptPresetId,
      styleId: request.styleId,
      generationLimit: request.generationLimit,
      builtinConcurrency: request.builtinConcurrency,
      enabledSheets: request.enabledSheets,
      referencesBySheet,
      referenceModeBySheet: request.referenceModeBySheet,
      promptOverridesBySheet
    };
    base.customFieldSchemaFingerprintsBySheet = Object.fromEntries(SHEET_NAMES.map((sheetName) => [
      sheetName,
      runtime.makeCustomFieldSchemaFingerprint(promptOverridesBySheet[sheetName].customFieldLabels ?? [])
    ]));
    const preset = {
      version: 9,
      catalogFingerprint: makeCatalogFingerprint(catalog),
      routeFingerprintsBySheet: runtime.makeBuiltinRouteFingerprintsBySheet(base, catalog),
      confirmedAt: clock().toISOString(),
      ...base
    };
    if (!runtime.validateBuiltinPromptPreset(preset) || !runtime.builtinPromptPresetMatchesCatalog(preset, catalog)) {
      fail('BUILTIN_PRESET_INVALID', '批次配置无法通过正式运行时校验', { status: 422 });
    }
    const definition = compileLegacyDefinition(catalog);
    for (const sheetName of preset.enabledSheets) {
      const promptSpec = runtime.makeBuiltinPromptSpec(definition, preset, {
        sheetName,
        productionNotes: '批次配置校验占位制作说明'
      });
      if (promptSpec.status !== 'configured') {
        fail('BUILTIN_PROMPT_NOT_CONFIGURED', `${sheetName} 的正式提示词尚未配置：${promptSpec.message}`, { status: 422 });
      }
    }
    const target = activation === 'pending'
      ? join(cacheRoot, PENDING_PRESET_FILENAME)
      : screenplayStoragePaths(cacheRoot).builtinPromptPreset;
    if (!isInside(projectRoot, target)) fail('PROJECT_ROOT_UNSAFE', '批次预设路径不安全', { status: 409 });
    await writeJsonFileAtomic(target, preset);
    if (activation === 'active') {
      await rm(join(cacheRoot, PENDING_PRESET_FILENAME), { force: true });
    }
    return publicPresetSummary(preset, referenceEntries);
  });

  const readValidatedPresetFile = async ({ projectId, target, missingIsNull = true }) => {
    try {
      const preset = JSON.parse(await readFile(target, 'utf8'));
      const runtime = await getPipelineRuntime();
      const catalog = await getCatalog();
      if (!runtime.validateBuiltinPromptPreset(preset) || !runtime.builtinPromptPresetMatchesCatalog(preset, catalog)) {
        fail('BUILTIN_PRESET_INVALID', '当前项目的批次预设已失效', { status: 409 });
      }
      const referenceEntries = await referenceStore.listImages({ projectId, styleId: preset.styleId });
      return { preset, summary: publicPresetSummary(preset, referenceEntries) };
    } catch (error) {
      if (error?.code === 'ENOENT' && missingIsNull) return null;
      if (error instanceof BuiltinBatchServiceError) throw error;
      fail('BUILTIN_PRESET_INVALID', '当前项目的批次预设无法读取', { status: 409, cause: error });
    }
  };

  const resolveSealedRebuildPresetLocation = async ({ projectId, pendingRunId, create }) => {
    const projectRoot = await canonicalProjectRoot(
      rootFromResolution(await resolveProjectRoot(projectId))
    );
    const promptStudioRoot = await safeProjectDirectory(
      projectRoot,
      'promptStudio',
      { create, label: '项目提示词状态' }
    );
    if (promptStudioRoot === null) return { projectRoot, target: null };
    const sealedRoot = await safeChildDirectory(
      projectRoot,
      promptStudioRoot,
      SEALED_REBUILD_PRESET_DIRECTORY,
      { create, label: '待自动重建预设' }
    );
    if (sealedRoot === null) return { projectRoot, target: null };
    const target = sealedRebuildPresetTarget(sealedRoot, pendingRunId);
    if (!isInside(projectRoot, target)) {
      fail('PROJECT_ROOT_UNSAFE', '待自动重建预设路径不安全', { status: 409 });
    }
    return { projectRoot, target };
  };

  const readSealedRebuildPresetFile = async ({
    projectId,
    pendingRunId,
    missingIsNull = false
  }) => {
    const { target } = await resolveSealedRebuildPresetLocation({
      projectId,
      pendingRunId,
      create: false
    });
    if (target === null) {
      if (missingIsNull) return null;
      fail('SEALED_REBUILD_PRESET_MISSING', '待自动重建配置快照不存在', { status: 409 });
    }
    try {
      const info = await lstat(target);
      if (!info.isFile() || info.isSymbolicLink()
        || info.size < 1 || info.size > MAX_SEALED_REBUILD_PRESET_BYTES) {
        fail('SEALED_REBUILD_PRESET_INVALID', '待自动重建配置快照文件不安全', {
          status: 409
        });
      }
      const envelope = JSON.parse(await readFile(target, 'utf8'));
      if (!exactKeys(envelope, SEALED_REBUILD_PRESET_KEYS)
        || envelope.version !== SEALED_REBUILD_PRESET_VERSION
        || envelope.pendingRunId !== pendingRunId
        || !canonicalTime(envelope.createdAt)
        || !SHA256_PATTERN.test(envelope.batchFingerprint)
        || canonicalSha256(envelope.preset) !== envelope.batchFingerprint) {
        fail('SEALED_REBUILD_PRESET_INVALID', '待自动重建配置快照身份或哈希无效', {
          status: 409
        });
      }
      const runtime = await getPipelineRuntime();
      const catalog = await getCatalog();
      if (!runtime.validateBuiltinPromptPreset(envelope.preset)
        || !runtime.builtinPromptPresetMatchesCatalog(envelope.preset, catalog)
        || envelope.preset.completionPolicy !== 'rebuild') {
        fail('SEALED_REBUILD_PRESET_INVALID', '待自动重建配置快照已失效', { status: 409 });
      }
      const referenceEntries = await referenceStore.listImages({
        projectId,
        styleId: envelope.preset.styleId
      });
      return {
        envelope,
        summary: publicPresetSummary(envelope.preset, referenceEntries)
      };
    } catch (error) {
      if (error?.code === 'ENOENT' && missingIsNull) return null;
      if (error?.code === 'ENOENT') {
        fail('SEALED_REBUILD_PRESET_MISSING', '待自动重建配置快照不存在', {
          status: 409,
          cause: error
        });
      }
      if (error instanceof BuiltinBatchServiceError) throw error;
      fail('SEALED_REBUILD_PRESET_INVALID', '待自动重建配置快照无法读取', {
        status: 409,
        cause: error
      });
    }
  };

  const claimSealedRebuildDecision = async ({ projectId, pendingRunId, decision }) => {
    if (!['activate', 'cancel'].includes(decision)) {
      fail('SEALED_REBUILD_DECISION_INVALID', '自动重建决策无效', { status: 409 });
    }
    const { projectRoot, target } = await resolveSealedRebuildPresetLocation({
      projectId,
      pendingRunId,
      create: true
    });
    const decisionTarget = `${target}.decision.v1.json`;
    if (!isInside(projectRoot, decisionTarget)) {
      fail('PROJECT_ROOT_UNSAFE', '自动重建决策路径不安全', { status: 409 });
    }
    const value = {
      version: 1,
      pendingRunId,
      decision,
      createdAt: clock().toISOString()
    };
    const temporaryTarget = `${decisionTarget}.tmp-${randomUUID()}`;
    let handle = null;
    try {
      handle = await open(temporaryTarget, 'wx');
      await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
      await handle.sync();
      await handle.close();
      handle = null;
      try {
        await link(temporaryTarget, decisionTarget);
        await syncParentDirectory(decisionTarget);
        return value;
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
      }
      const decisionStat = await lstat(decisionTarget);
      if (!decisionStat.isFile()
        || decisionStat.isSymbolicLink()
        || decisionStat.size <= 0
        || decisionStat.size > MAX_REBUILD_DECISION_BYTES) {
        fail('SEALED_REBUILD_DECISION_INVALID', '自动重建决策记录文件无效', {
          status: 409
        });
      }
      const existing = JSON.parse(await readFile(decisionTarget, 'utf8'));
      if (!exactKeys(existing, REBUILD_DECISION_KEYS)
        || existing.version !== 1
        || existing.pendingRunId !== pendingRunId
        || !['activate', 'cancel'].includes(existing.decision)
        || !canonicalTime(existing.createdAt)) {
        fail('SEALED_REBUILD_DECISION_INVALID', '自动重建决策记录身份无效', {
          status: 409
        });
      }
      if (existing.decision !== decision) {
        fail(
          existing.decision === 'cancel'
            ? 'SEALED_REBUILD_CANCELLED'
            : 'SEALED_REBUILD_ACTIVATION_COMMITTED',
          existing.decision === 'cancel'
            ? '自动重建已被用户取消，禁止迟到激活'
            : '自动重建已经进入不可逆激活提交点，不能再取消',
          { status: 409 }
        );
      }
      return existing;
    } catch (error) {
      if (error instanceof BuiltinBatchServiceError) throw error;
      if (error?.code === 'ENOENT' || error instanceof SyntaxError) {
        fail('SEALED_REBUILD_DECISION_INVALID', '自动重建决策记录无法读取', {
          status: 409,
          cause: error
        });
      }
      throw error;
    } finally {
      await handle?.close().catch(() => {});
      await rm(temporaryTarget, { force: true }).catch(() => {});
    }
  };

  const sealedRebuildResult = ({ envelope, summary }) => {
    const fingerprints = rebuildPresetFingerprints(envelope.preset);
    if (fingerprints.batchFingerprint !== envelope.batchFingerprint) {
      fail('SEALED_REBUILD_PRESET_INVALID', '待自动重建配置快照哈希发生冲突', {
        status: 409
      });
    }
    return Object.freeze({
      pendingRunId: envelope.pendingRunId,
      preset: cloneFrozen(envelope.preset),
      summary: cloneFrozen(summary),
      configBasis: Object.freeze({
        pendingRunId: envelope.pendingRunId,
        confirmedAt: envelope.preset.confirmedAt,
        completionPolicy: 'rebuild',
        promptPresetId: envelope.preset.promptPresetId,
        basePromptFingerprint: fingerprints.basePromptFingerprint,
        styleFingerprint: fingerprints.styleFingerprint,
        referenceFingerprint: fingerprints.referenceFingerprint,
        enabledSheets: Object.freeze([...envelope.preset.enabledSheets]),
        generationLimit: envelope.preset.generationLimit,
        batchFingerprint: fingerprints.batchFingerprint,
        createdAt: envelope.createdAt
      })
    });
  };

  const readPreset = async ({ projectId }) => {
    const projectRoot = await canonicalProjectRoot(rootFromResolution(await resolveProjectRoot(projectId)));
    const cacheRoot = await resolveProjectScreenplayRoot(projectRoot);
    const target = screenplayStoragePaths(cacheRoot).builtinPromptPreset;
    if (!isInside(projectRoot, target)) fail('PROJECT_ROOT_UNSAFE', '批次预设路径不安全', { status: 409 });
    return (await readValidatedPresetFile({ projectId, target }))?.summary ?? null;
  };

  const readPendingPreset = async ({ projectId }) => {
    const projectRoot = await canonicalProjectRoot(rootFromResolution(await resolveProjectRoot(projectId)));
    const cacheRoot = await resolveProjectScreenplayRoot(projectRoot);
    const target = join(cacheRoot, PENDING_PRESET_FILENAME);
    if (!isInside(projectRoot, target)) fail('PROJECT_ROOT_UNSAFE', '待激活批次预设路径不安全', { status: 409 });
    return (await readValidatedPresetFile({ projectId, target }))?.summary ?? null;
  };

  const sealPendingRebuildPreset = ({
    projectId,
    pendingRunId,
    expectedConfirmedAt
  }) => withProjectWrite(projectId, async () => {
    if (!canonicalTime(expectedConfirmedAt)) {
      fail('PRESET_REVISION_MISMATCH', '待重建批次配置确认时间无效', { status: 409 });
    }
    const projectRoot = await canonicalProjectRoot(
      rootFromResolution(await resolveProjectRoot(projectId))
    );
    const cacheRoot = await resolveProjectScreenplayRoot(projectRoot);
    const pendingTarget = join(cacheRoot, PENDING_PRESET_FILENAME);
    if (!isInside(projectRoot, pendingTarget)) {
      fail('PROJECT_ROOT_UNSAFE', '待激活批次预设路径不安全', { status: 409 });
    }
    const loaded = await readValidatedPresetFile({
      projectId,
      target: pendingTarget,
      missingIsNull: false
    });
    if (!loaded || loaded.preset.confirmedAt !== expectedConfirmedAt
      || loaded.preset.completionPolicy !== 'rebuild') {
      fail('PRESET_REVISION_MISMATCH', '待重建批次配置已经变化或不是 rebuild', {
        status: 409
      });
    }
    const fingerprints = rebuildPresetFingerprints(loaded.preset);
    const existing = await readSealedRebuildPresetFile({
      projectId,
      pendingRunId,
      missingIsNull: true
    });
    if (existing) {
      if (existing.envelope.batchFingerprint !== fingerprints.batchFingerprint
        || existing.envelope.preset.confirmedAt !== expectedConfirmedAt) {
        fail('SEALED_REBUILD_PRESET_CONFLICT', '同一 pendingRunId 已绑定不同配置', {
          status: 409
        });
      }
      return sealedRebuildResult(existing);
    }
    const { target } = await resolveSealedRebuildPresetLocation({
      projectId,
      pendingRunId,
      create: true
    });
    const envelope = {
      version: SEALED_REBUILD_PRESET_VERSION,
      pendingRunId,
      createdAt: clock().toISOString(),
      batchFingerprint: fingerprints.batchFingerprint,
      preset: loaded.preset
    };
    await writeJsonFileAtomic(target, envelope);
    return sealedRebuildResult({ envelope, summary: loaded.summary });
  });

  const readSealedRebuildPreset = async ({
    projectId,
    pendingRunId,
    expectedBatchFingerprint = null
  }) => {
    if (expectedBatchFingerprint !== null && !SHA256_PATTERN.test(expectedBatchFingerprint)) {
      fail('SEALED_REBUILD_PRESET_INVALID', '待自动重建配置快照预期哈希无效', {
        status: 409
      });
    }
    const loaded = await readSealedRebuildPresetFile({ projectId, pendingRunId });
    if (expectedBatchFingerprint !== null
      && loaded.envelope.batchFingerprint !== expectedBatchFingerprint) {
      fail('SEALED_REBUILD_PRESET_CONFLICT', '待自动重建配置快照哈希冲突', {
        status: 409
      });
    }
    return sealedRebuildResult(loaded);
  };

  const freezeSealedRebuildCandidates = async ({
    projectId,
    pendingRunId,
    expectedBatchFingerprint,
    signal = null
  }) => {
    if (!SHA256_PATTERN.test(expectedBatchFingerprint)) {
      fail('SEALED_REBUILD_PRESET_INVALID', '待自动重建配置快照预期哈希无效', {
        status: 409
      });
    }
    const sealed = await readSealedRebuildPreset({
      projectId,
      pendingRunId,
      expectedBatchFingerprint
    });
    const projectRoot = await canonicalProjectRoot(
      rootFromResolution(await resolveProjectRoot(projectId))
    );
    const materialized = await materializeProjectRuntime({ projectId, projectRoot });
    if (!materialized?.scriptsRoot) {
      fail('PROJECT_ROOT_UNAVAILABLE', '无法准备冻结候选所需的软件运行时', { status: 503 });
    }
    const snapshot = await freezeCandidateSnapshot({
      projectRoot,
      softwareScriptsRoot: materialized.scriptsRoot,
      pendingRunId,
      preset: sealed.preset,
      batchFingerprint: sealed.configBasis.batchFingerprint,
      createdAt: sealed.configBasis.createdAt,
      signal
    });
    if (snapshot?.runId !== pendingRunId
      || snapshot?.batchFingerprint !== sealed.configBasis.batchFingerprint
      || !SHA256_PATTERN.test(snapshot?.candidateFingerprint)) {
      fail('FROZEN_CANDIDATE_SNAPSHOT_MISMATCH', '冻结候选快照身份或哈希不一致', {
        status: 409
      });
    }
    return Object.freeze({
      pendingRunId,
      candidateFingerprint: snapshot.candidateFingerprint,
      candidateCount: Array.isArray(snapshot.candidates) ? snapshot.candidates.length : 0
    });
  };

  const prepareClassificationScope = ({
    projectId,
    runId,
    expectedPresetConfirmedAt,
    runCreatedAt,
    signal = null
  }) => withProjectWrite(projectId, async () => {
    if (!BUILTIN_RUN_ID_PATTERN.test(runId)
      || !canonicalTime(expectedPresetConfirmedAt)
      || !canonicalTime(runCreatedAt)) {
      fail('INVALID_CLASSIFICATION_RUN_SNAPSHOT', '分类 run 的冻结身份无效', {
        status: 409
      });
    }
    const projectRoot = await canonicalProjectRoot(
      rootFromResolution(await resolveProjectRoot(projectId))
    );
    const cacheRoot = await resolveProjectScreenplayRoot(projectRoot);
    const activePresetTarget = screenplayStoragePaths(cacheRoot).builtinPromptPreset;
    if (!isInside(projectRoot, activePresetTarget)) {
      fail('PROJECT_ROOT_UNSAFE', '批次预设路径不安全', { status: 409 });
    }
    const loaded = await readValidatedPresetFile({
      projectId,
      target: activePresetTarget,
      missingIsNull: false
    });
    if (!loaded || loaded.preset.confirmedAt !== expectedPresetConfirmedAt) {
      fail('PRESET_REVISION_MISMATCH', '分类 run 绑定的批次配置已经变化', {
        status: 409
      });
    }
    const batchFingerprint = canonicalSha256(loaded.preset);
    const builtinGenerationRoot = screenplayStoragePaths(cacheRoot).builtinGeneration;
    let snapshot;
    try {
      snapshot = await readCandidateSnapshot({ builtinGenerationRoot, runId });
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      const materialized = await materializeProjectRuntime({ projectId, projectRoot });
      if (!materialized?.scriptsRoot || !isAbsolute(materialized.scriptsRoot)) {
        fail('PROJECT_ROOT_UNAVAILABLE', '无法准备冻结候选所需的软件运行时', {
          status: 503
        });
      }
      snapshot = await freezeCandidateSnapshot({
        projectRoot,
        softwareScriptsRoot: materialized.scriptsRoot,
        pendingRunId: runId,
        preset: loaded.preset,
        batchFingerprint,
        createdAt: runCreatedAt,
        signal
      });
    }
    let frozen;
    try {
      frozen = validateFrozenCandidateSnapshot(snapshot);
    } catch (error) {
      fail('FROZEN_CANDIDATE_SNAPSHOT_MISMATCH', '分类冻结候选快照无效', {
        status: 409,
        cause: error
      });
    }
    if (frozen.runId !== runId
      || frozen.batchConfirmedAt !== expectedPresetConfirmedAt
      || frozen.batchFingerprint !== batchFingerprint
      || frozen.completionPolicy !== loaded.preset.completionPolicy
      || frozen.generationLimit !== loaded.preset.generationLimit
      || frozen.analysisConcurrency !== (loaded.preset.builtinConcurrency ?? 4)
      || JSON.stringify(frozen.enabledSheets) !== JSON.stringify(loaded.preset.enabledSheets)) {
      fail(
        'FROZEN_CANDIDATE_SNAPSHOT_MISMATCH',
        '分类冻结候选快照与当前 run 或批次配置不一致',
        { status: 409 }
      );
    }
    const classificationScope = selectClassificationScope({
      scopeVersion: 1,
      batchConfirmedAt: frozen.batchConfirmedAt,
      completionPolicy: frozen.completionPolicy,
      generationLimit: frozen.generationLimit,
      analysisConcurrency: frozen.analysisConcurrency,
      cursor: 0,
      candidates: frozen.candidates,
      previousWindow: null
    });
    if (classificationScope.candidateFingerprint !== frozen.candidateFingerprint) {
      fail(
        'FROZEN_CANDIDATE_SNAPSHOT_MISMATCH',
        '分类窗口与冻结候选指纹不一致',
        { status: 409 }
      );
    }
    return Object.freeze({
      classificationScope,
      candidateSnapshotReference: Object.freeze({
        version: 1,
        runId: frozen.runId,
        batchConfirmedAt: frozen.batchConfirmedAt,
        batchFingerprint: frozen.batchFingerprint,
        candidateFingerprint: frozen.candidateFingerprint,
        scopeStartCursor: 0
      })
    });
  });

  const activateSealedRebuildPreset = ({
    projectId,
    pendingRunId,
    expectedBatchFingerprint
  }) => withProjectWrite(projectId, async () => {
    if (!SHA256_PATTERN.test(expectedBatchFingerprint)) {
      fail('SEALED_REBUILD_PRESET_INVALID', '待自动重建配置快照预期哈希无效', {
        status: 409
      });
    }
    const loaded = await readSealedRebuildPresetFile({ projectId, pendingRunId });
    if (loaded.envelope.batchFingerprint !== expectedBatchFingerprint) {
      fail('SEALED_REBUILD_PRESET_CONFLICT', '待自动重建配置快照哈希冲突', {
        status: 409
      });
    }
    await claimSealedRebuildDecision({
      projectId,
      pendingRunId,
      decision: 'activate'
    });
    const projectRoot = await canonicalProjectRoot(
      rootFromResolution(await resolveProjectRoot(projectId))
    );
    const cacheRoot = await resolveProjectScreenplayRoot(projectRoot);
    const activeTarget = screenplayStoragePaths(cacheRoot).builtinPromptPreset;
    const pendingTarget = join(cacheRoot, PENDING_PRESET_FILENAME);
    if (!isInside(projectRoot, activeTarget) || !isInside(projectRoot, pendingTarget)) {
      fail('PROJECT_ROOT_UNSAFE', '批次预设路径不安全', { status: 409 });
    }
    const currentPending = await readValidatedPresetFile({
      projectId,
      target: pendingTarget,
      missingIsNull: true
    });
    const removeCurrentPending = Boolean(currentPending
      && canonicalSha256(currentPending.preset) === loaded.envelope.batchFingerprint);
    await writeJsonFileAtomic(activeTarget, loaded.envelope.preset);
    if (removeCurrentPending) {
      await rm(pendingTarget, { force: true });
    }
    return loaded.summary;
  });

  const cancelSealedRebuildPreset = ({ projectId, pendingRunId }) => withProjectWrite(
    projectId,
    async () => {
      const { target: sealedTarget } = await resolveSealedRebuildPresetLocation({
        projectId,
        pendingRunId,
        create: true
      });
      const decisionExists = await lstat(`${sealedTarget}.decision.v1.json`).then(
        () => true,
        (error) => {
          if (error?.code === 'ENOENT') return false;
          throw error;
        }
      );
      if (decisionExists) {
        await claimSealedRebuildDecision({
          projectId,
          pendingRunId,
          decision: 'cancel'
        });
        return Object.freeze({ pendingRunId, cancelled: true });
      }
      const loaded = await readSealedRebuildPresetFile({
        projectId,
        pendingRunId,
        missingIsNull: true
      });
      if (loaded) {
        const projectRoot = await canonicalProjectRoot(
          rootFromResolution(await resolveProjectRoot(projectId))
        );
        const cacheRoot = await resolveProjectScreenplayRoot(projectRoot);
        const activeTarget = screenplayStoragePaths(cacheRoot).builtinPromptPreset;
        const active = await readValidatedPresetFile({
          projectId,
          target: activeTarget,
          missingIsNull: true
        });
        if (active
          && canonicalSha256(active.preset) === loaded.envelope.batchFingerprint) {
          fail(
            'SEALED_REBUILD_DECISION_INDETERMINATE',
            '当前正式配置无法证明自动重建是否已经激活，禁止臆造取消或激活决策',
            { status: 409 }
          );
        }
      }
      await claimSealedRebuildDecision({
        projectId,
        pendingRunId,
        decision: 'cancel'
      });
      return Object.freeze({ pendingRunId, cancelled: true });
    }
  );

  const activatePendingPreset = ({ projectId, expectedConfirmedAt }) => withProjectWrite(projectId, async () => {
    const projectRoot = await canonicalProjectRoot(rootFromResolution(await resolveProjectRoot(projectId)));
    const cacheRoot = await resolveProjectScreenplayRoot(projectRoot);
    const pendingTarget = join(cacheRoot, PENDING_PRESET_FILENAME);
    const activeTarget = screenplayStoragePaths(cacheRoot).builtinPromptPreset;
    if (!isInside(projectRoot, pendingTarget) || !isInside(projectRoot, activeTarget)) {
      fail('PROJECT_ROOT_UNSAFE', '批次预设路径不安全', { status: 409 });
    }
    const loaded = await readValidatedPresetFile({ projectId, target: pendingTarget, missingIsNull: false });
    if (!loaded || loaded.preset.confirmedAt !== expectedConfirmedAt) {
      fail('PRESET_REVISION_MISMATCH', '待重建批次配置已经变化', { status: 409 });
    }
    await writeJsonFileAtomic(activeTarget, loaded.preset);
    await rm(pendingTarget, { force: true });
    return loaded.summary;
  });

  const discardPendingPreset = ({ projectId }) => withProjectWrite(projectId, async () => {
    const projectRoot = await canonicalProjectRoot(rootFromResolution(await resolveProjectRoot(projectId)));
    const cacheRoot = await resolveProjectScreenplayRoot(projectRoot);
    const target = join(cacheRoot, PENDING_PRESET_FILENAME);
    if (!isInside(projectRoot, target)) fail('PROJECT_ROOT_UNSAFE', '待激活批次预设路径不安全', { status: 409 });
    await rm(target, { force: true });
    return true;
  });

  const {
    invalidateClassificationCache,
    hasClassificationCache,
    tryReuseClassification
  } = createClassificationCacheActions({
    withProjectWrite,
    readPreset,
    resolveProjectRoot: async (projectId) => canonicalProjectRoot(
      rootFromResolution(await resolveProjectRoot(projectId))
    ),
    materializeProjectRuntime,
    createClassificationSession,
    fail
  });

  const readDraftFileAt = async (projectRoot, ownerRoot) => {
    const target = join(ownerRoot, BATCH_DRAFT_FILENAME);
    if (!isInside(projectRoot, target)) fail('PROJECT_ROOT_UNSAFE', '批次草稿路径不安全', { status: 409 });
    try {
      const info = await lstat(target);
      if (!info.isFile() || info.isSymbolicLink()) fail('INVALID_BATCH_DRAFT_FILE', '项目批次草稿文件不安全', { status: 409 });
      return normalizeDraftFile(JSON.parse(await readFile(target, 'utf8')));
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      if (error instanceof BuiltinBatchServiceError && error.code === 'INVALID_BATCH_DRAFT_FILE') throw error;
      fail('INVALID_BATCH_DRAFT_FILE', '项目批次草稿文件无法读取', { status: 409, cause: error });
    }
  };

  const readDraftFile = async (projectRoot) => {
    const stateRoot = await safeProjectDirectory(
      projectRoot,
      'promptStudio',
      { create: false, label: '项目提示词状态' }
    );
    const current = stateRoot ? await readDraftFileAt(projectRoot, stateRoot) : null;
    if (current) return current;
    const legacyRoot = await safeProjectDirectory(
      projectRoot,
      'legacyCache',
      { create: false, label: '项目 Cache' }
    );
    return legacyRoot ? readDraftFileAt(projectRoot, legacyRoot) : null;
  };

  const readDraft = async ({ projectId, styleId }) => {
    if (!STYLE_SET.has(styleId)) fail('INVALID_BATCH_STYLE', '制作风格无效');
    const projectRoot = await canonicalProjectRoot(rootFromResolution(await resolveProjectRoot(projectId)));
    const draftFile = await readDraftFile(projectRoot);
    const customFieldsBySheet = draftFile?.styles?.[styleId];
    if (!customFieldsBySheet) return null;
    return {
      version: BUILTIN_BATCH_DRAFT_VERSION,
      styleId,
      updatedAt: draftFile.updatedAt,
      customFieldsBySheet: structuredClone(customFieldsBySheet)
    };
  };

  const saveDraft = ({ projectId, draft }) => withProjectWrite(projectId, async () => {
    const request = normalizeDraftRequest(draft);
    const projectRoot = await canonicalProjectRoot(rootFromResolution(await resolveProjectRoot(projectId)));
    const current = await readDraftFile(projectRoot);
    const stateRoot = await safeProjectDirectory(
      projectRoot,
      'promptStudio',
      { create: true, label: '项目提示词状态' }
    );
    const updatedAt = clock().toISOString();
    const next = {
      version: BUILTIN_BATCH_DRAFT_VERSION,
      updatedAt,
      styles: {
        ...(current?.styles ?? {}),
        [request.styleId]: request.customFieldsBySheet
      }
    };
    const target = join(stateRoot, BATCH_DRAFT_FILENAME);
    await writeJsonFileAtomic(target, next);
    return {
      version: BUILTIN_BATCH_DRAFT_VERSION,
      styleId: request.styleId,
      updatedAt,
      customFieldsBySheet: structuredClone(request.customFieldsBySheet)
    };
  });

  return Object.freeze({
    savePreset, readPreset, readPendingPreset,
    sealPendingRebuildPreset, readSealedRebuildPreset, freezeSealedRebuildCandidates,
    prepareClassificationScope,
    activateSealedRebuildPreset, cancelSealedRebuildPreset,
    activatePendingPreset, discardPendingPreset,
    invalidateClassificationCache, hasClassificationCache, tryReuseClassification, saveDraft, readDraft
  });
}
