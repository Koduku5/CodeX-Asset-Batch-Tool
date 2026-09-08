import {
  ROUTE_BRANCH_FILE_KIND,
  ROUTE_MODULE_PACKAGE_KIND,
  ROUTE_PRESET_PACKAGE_KIND,
} from '../route-module-workbench.mjs';
import { MAX_PROMPT_PRESET_COUNT } from '../../../shared/prompt-preset-state-contract.mjs';
import { validatePortablePresetCandidate } from './candidate-validator.mjs';
import { PortablePresetImportError, portablePresetIssue, throwPortablePresetIssues } from './issues.mjs';
import {
  createShapeInspector,
  isRecord,
} from './strict-shape.mjs';

const MAX_PORTABLE_FILE_BYTES = 5 * 1024 * 1024;
const CURRENT_PRESET_KEYS = ['id', 'name', 'revision', 'source', 'updatedAt', 'templates', 'modules'];
const LEGACY_V2_PRESET_KEYS = ['id', 'name', 'revision', 'source', 'updatedAt', 'modules'];
const PACKAGE_KEYS = ['kind', 'formatVersion', 'preset', 'exportedAt', 'author', 'source', 'templates', 'modules'];
const PACKAGE_SOURCE_KEYS = ['catalogVersion', 'catalogFingerprint', 'enhancerId', 'enhancerVersion'];
const clone = (value) => JSON.parse(JSON.stringify(value));
const issueContext = (fileName, presetIndex, presetId) => ({ fileName, presetIndex, presetId });

function decodeState(value, fileName, issues) {
  const version = value?.version;
  const topContext = issueContext(fileName, null, null);
  if (![1, 2, 3].includes(version)) {
    issues.push(portablePresetIssue({ ...topContext, code: 'UNSUPPORTED_PRESET_STATE_VERSION', path: 'version', message: `不支持预设状态版本 ${String(version)}` }));
    return [];
  }
  const inspector = createShapeInspector(topContext, issues);
  inspector.exactObject(
    value,
    version === 1 ? ['version', 'activePresetId', 'presets'] : ['version', 'presets'],
    version === 1 ? [] : ['activePresetId'],
    '$',
  );
  if (!Array.isArray(value.presets) || !value.presets.length) {
    issues.push(portablePresetIssue({ ...topContext, code: 'EMPTY_PRESET_STATE', path: 'presets', message: '必须包含至少一个预设' }));
    return [];
  }
  if (value.presets.length > MAX_PROMPT_PRESET_COUNT) {
    issues.push(portablePresetIssue({
      ...topContext,
      code: 'PRESET_COUNT_LIMIT',
      path: 'presets',
      message: `单个状态文件不能超过 ${MAX_PROMPT_PRESET_COUNT} 个预设`,
    }));
    return [];
  }
  const decoded = [];
  const ids = new Set();
  value.presets.forEach((raw, presetIndex) => {
    const presetId = typeof raw?.id === 'string' ? raw.id : null;
    const context = issueContext(fileName, presetIndex, presetId);
    const basePath = `presets[${presetIndex}]`;
    const presetInspector = createShapeInspector(context, issues);
    const keys = version === 2 ? LEGACY_V2_PRESET_KEYS : CURRENT_PRESET_KEYS;
    const optionalKeys = version === 2 ? ['templates', 'derivationPresets'] : ['derivationPresets'];
    if (!presetInspector.exactObject(raw, keys, optionalKeys, basePath)) return;
    if (ids.has(raw.id)) {
      issues.push(portablePresetIssue({ ...context, code: 'DUPLICATE_PRESET_ID', path: `${basePath}.id`, message: `预设 ID ${raw.id} 重复` }));
      return;
    }
    ids.add(raw.id);
    const mapped = version === 2 && !Object.prototype.hasOwnProperty.call(raw, 'templates')
      ? { ...clone(raw), templates: {} }
      : clone(raw);
    const preset = validatePortablePresetCandidate(mapped, { basePath, fileName, presetIndex, presetId }, issues);
    if (preset) decoded.push({
      fileName,
      presetIndex,
      presetId: preset.id,
      preset,
      identityMode: 'stable-id',
    });
  });
  if (version === 1) {
    if (typeof value.activePresetId !== 'string' || !ids.has(value.activePresetId)) {
      issues.push(portablePresetIssue({ ...topContext, code: 'INVALID_ACTIVE_PRESET_ID', path: 'activePresetId', message: '当前预设 ID 必须指向文件中的一个预设' }));
    } else {
      return decoded.map((record) => ({
        ...record,
        preferredActivePresetId: value.activePresetId,
      }));
    }
  }
  return decoded;
}

function decodePackage(value, fileName, issues) {
  const presetId = typeof value?.preset?.id === 'string' ? value.preset.id : null;
  const context = issueContext(fileName, 0, presetId);
  if ([ROUTE_BRANCH_FILE_KIND, ROUTE_MODULE_PACKAGE_KIND].includes(value?.kind)) {
    issues.push(portablePresetIssue({ ...context, code: 'WRONG_ARTIFACT_KIND', path: 'kind', message: '分支文件只能从“导入分支”入口导入' }));
    return [];
  }
  const before = issues.length;
  const inspector = createShapeInspector(context, issues);
  if (!inspector.exactObject(value, PACKAGE_KEYS, ['derivationPresets'], '$')) return [];
  if (value.kind !== ROUTE_PRESET_PACKAGE_KIND) inspector.add('INVALID_PACKAGE_KIND', 'kind', '不是 KA Prompt 整套预设包');
  if (value.formatVersion !== 1) inspector.add('UNSUPPORTED_PRESET_PACKAGE_VERSION', 'formatVersion', `不支持整套预设包版本 ${String(value.formatVersion)}`);
  inspector.exactObject(value.preset, ['id', 'name', 'revision'], [], 'preset');
  inspector.exactObject(value.source, PACKAGE_SOURCE_KEYS, [], 'source');
  if (typeof value.exportedAt !== 'string' || !Number.isFinite(Date.parse(value.exportedAt))) inspector.add('INVALID_EXPORTED_AT', 'exportedAt', '必须是合法日期时间字符串');
  if (typeof value.author !== 'string') inspector.add('INVALID_AUTHOR', 'author', '必须是字符串');
  if (isRecord(value.source)) {
    for (const key of ['catalogFingerprint', 'enhancerId']) {
      if (typeof value.source[key] !== 'string') inspector.add('INVALID_FIELD_TYPE', `source.${key}`, '必须是字符串');
    }
    for (const key of ['catalogVersion', 'enhancerVersion']) {
      if (value.source[key] !== null && !['string', 'number'].includes(typeof value.source[key])) inspector.add('INVALID_FIELD_TYPE', `source.${key}`, '必须是字符串、数字或 null');
    }
  }
  if (issues.length !== before) return [];
  const candidate = isRecord(value.preset) ? {
    ...clone(value.preset),
    source: fileName,
    updatedAt: value.exportedAt,
    templates: clone(value.templates),
    modules: clone(value.modules),
    ...(Object.hasOwn(value, 'derivationPresets') ? { derivationPresets: clone(value.derivationPresets) } : {}),
  } : null;
  if (!candidate) return [];
  const preset = validatePortablePresetCandidate(candidate, { basePath: 'preset', fileName, presetIndex: 0, presetId }, issues);
  return preset ? [{
    fileName,
    presetIndex: 0,
    presetId: preset.id,
    preset,
    identityMode: 'id-or-name',
  }] : [];
}

export function decodePortablePresetText(text, fileName = '（未命名文件）') {
  let value;
  try { value = JSON.parse(text); }
  catch {
    throw new PortablePresetImportError(portablePresetIssue({ fileName, code: 'INVALID_JSON', path: '$', message: '文件不是有效 JSON' }));
  }
  const issues = [];
  const decoded = isRecord(value) && typeof value.kind === 'string'
    ? decodePackage(value, fileName, issues)
    : decodeState(value, fileName, issues);
  throwPortablePresetIssues(issues);
  return decoded;
}

export async function decodePortablePresetFiles(files) {
  const selectedFiles = Array.from(files ?? []);
  if (selectedFiles.length > MAX_PROMPT_PRESET_COUNT) {
    throw new PortablePresetImportError(portablePresetIssue({
      fileName: '（所选文件）',
      code: 'PORTABLE_FILE_COUNT_LIMIT',
      path: '$',
      message: `一次最多选择 ${MAX_PROMPT_PRESET_COUNT} 个预设文件`,
    }));
  }
  const decoded = [];
  const issues = [];
  for (const file of selectedFiles) {
    const fileName = String(file?.name || '（未命名文件）');
    if (!Number.isFinite(file?.size) || file.size < 0 || file.size > MAX_PORTABLE_FILE_BYTES) {
      issues.push(portablePresetIssue({ fileName, code: 'PORTABLE_FILE_TOO_LARGE', path: '$', message: '文件大小无效或超过 5 MiB' }));
      continue;
    }
    try {
      const records = decodePortablePresetText(await file.text(), fileName);
      if (decoded.length + records.length > MAX_PROMPT_PRESET_COUNT) {
        issues.push(portablePresetIssue({
          fileName,
          code: 'PRESET_COUNT_LIMIT',
          path: 'presets',
          message: `所选文件合计不能超过 ${MAX_PROMPT_PRESET_COUNT} 个预设`,
        }));
        break;
      }
      decoded.push(...records);
    }
    catch (error) {
      if (error instanceof PortablePresetImportError) {
        issues.push(...error.issues);
        if (error.issues.some(({ code }) => code === 'PRESET_COUNT_LIMIT')) break;
      }
      else issues.push(portablePresetIssue({ fileName, code: 'FILE_READ_FAILED', path: '$', message: String(error?.message || '文件读取失败') }));
    }
  }
  throwPortablePresetIssues(issues);
  return decoded;
}
