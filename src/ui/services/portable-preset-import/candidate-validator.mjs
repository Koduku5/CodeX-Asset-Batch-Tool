import {
  MAX_PROMPT_PRESET_NAME_LENGTH,
  MAX_PROMPT_PRESET_SOURCE_LENGTH,
  MAX_PROMPT_PRESET_UPDATED_AT_LENGTH,
  PROMPT_PRESET_ID_PATTERN,
} from '../../../shared/prompt-preset-state-contract.mjs';
import {
  DEFAULT_ALLOWED_TARGET_FIELDS,
  ROUTE_PRESET_PACKAGE_KIND,
  parseRoutePresetPackage,
  validateRouteModule,
} from '../route-module-workbench.mjs';
import { routeTargetFieldsFromTemplateDrafts } from '../../features/prompt-studio/templates/template-drafts.mjs';
import { validateDerivationPresets } from '../../../shared/derivation-preset-contract.mjs';
import { PortablePresetImportError, portablePresetIssue } from './issues.mjs';
import {
  createShapeInspector,
  inspectPortableModules,
  inspectPortableTemplates,
} from './strict-shape.mjs';

const EMPTY_PACKAGE_SOURCE = Object.freeze({
  catalogVersion: null,
  catalogFingerprint: '',
  enhancerId: '',
  enhancerVersion: null,
});

const semanticIssues = (error, context, path) => {
  if (error instanceof PortablePresetImportError) return error.issues;
  const details = Array.isArray(error?.details) ? error.details : [];
  if (details.length) return details.map((detail) => portablePresetIssue({
    ...context,
    code: error?.code || 'INVALID_PRESET_CONTENT',
    path: `${path}.${String(detail?.path || '').replace(/^\.+/u, '')}`,
    message: String(detail?.message || error?.message || '预设内容无效'),
  }));
  return [portablePresetIssue({
    ...context,
    code: error?.code || 'INVALID_PRESET_CONTENT',
    path,
    message: String(error?.message || '预设内容无效'),
  })];
};

function inspectPresetScalars(raw, basePath, inspector) {
  const { add } = inspector;
  if (typeof raw.id !== 'string' || !PROMPT_PRESET_ID_PATTERN.test(raw.id)) add('INVALID_PRESET_ID', `${basePath}.id`, '必须是合法稳定预设 ID');
  if (typeof raw.name !== 'string' || !raw.name.trim() || raw.name.length > MAX_PROMPT_PRESET_NAME_LENGTH) add('INVALID_PRESET_NAME', `${basePath}.name`, `必须是 1–${MAX_PROMPT_PRESET_NAME_LENGTH} 个字符`);
  if (!Number.isSafeInteger(raw.revision) || raw.revision < 1) add('INVALID_PRESET_REVISION', `${basePath}.revision`, '必须是大于等于 1 的安全整数');
  if (typeof raw.source !== 'string' || raw.source.length > MAX_PROMPT_PRESET_SOURCE_LENGTH) add('INVALID_PRESET_SOURCE', `${basePath}.source`, `必须是不超过 ${MAX_PROMPT_PRESET_SOURCE_LENGTH} 个字符的字符串`);
  if (typeof raw.updatedAt !== 'string' || raw.updatedAt.length > MAX_PROMPT_PRESET_UPDATED_AT_LENGTH) add('INVALID_PRESET_UPDATED_AT', `${basePath}.updatedAt`, `必须是不超过 ${MAX_PROMPT_PRESET_UPDATED_AT_LENGTH} 个字符的字符串`);
}

export function validatePortablePresetCandidate(raw, {
  basePath,
  fileName,
  presetIndex,
  presetId,
}, issues) {
  const context = { fileName, presetIndex, presetId };
  const before = issues.length;
  const inspector = createShapeInspector(context, issues);
  inspectPresetScalars(raw, basePath, inspector);
  inspectPortableTemplates(raw.templates, `${basePath}.templates`, inspector);
  inspectPortableModules(raw.modules, `${basePath}.modules`, inspector);
  try { validateDerivationPresets(raw.derivationPresets); }
  catch (error) { issues.push(...semanticIssues(error, context, `${basePath}.derivationPresets`)); }
  if (issues.length !== before) return null;

  let templates;
  try {
    templates = parseRoutePresetPackage({
      kind: ROUTE_PRESET_PACKAGE_KIND,
      formatVersion: 1,
      preset: { id: raw.id, name: raw.name, revision: raw.revision },
      exportedAt: raw.updatedAt,
      author: '',
      source: EMPTY_PACKAGE_SOURCE,
      templates: raw.templates,
      modules: [],
    }).templates;
  } catch (error) {
    issues.push(...semanticIssues(error, context, `${basePath}.templates`));
    return null;
  }
  const modules = [];
  const moduleIds = new Set();
  for (const [index, module] of raw.modules.entries()) {
    if (moduleIds.has(module.id)) {
      issues.push(portablePresetIssue({ ...context, code: 'DUPLICATE_BRANCH_ID', path: `${basePath}.modules[${index}].id`, message: `分支 ID ${module.id} 重复` }));
      continue;
    }
    moduleIds.add(module.id);
    try {
      const allowedTargetFields = routeTargetFieldsFromTemplateDrafts(
        templates,
        module.scope,
        [...DEFAULT_ALLOWED_TARGET_FIELDS],
      );
      const result = validateRouteModule(module, { allowedTargetFields });
      if (!result.valid) {
        issues.push(...result.errors.map((detail) => portablePresetIssue({
          ...context,
          code: 'INVALID_MODULE',
          path: `${basePath}.modules[${index}].${String(detail.path || '').replace(/^\.+/u, '')}`,
          message: String(detail.message || '预设内容无效'),
        })));
        continue;
      }
      modules.push(result.module);
    } catch (error) {
      issues.push(...semanticIssues(error, context, `${basePath}.modules[${index}]`));
    }
  }
  if (issues.length !== before) return null;
  return { id: raw.id, name: raw.name, revision: raw.revision, source: raw.source, updatedAt: raw.updatedAt, templates, modules,
    ...(Object.hasOwn(raw, 'derivationPresets') ? { derivationPresets: validateDerivationPresets(raw.derivationPresets) } : {}) };
}
