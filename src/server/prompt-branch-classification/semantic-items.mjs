import { createHash } from 'node:crypto';

import { candidateForRequest, fail } from './contracts.mjs';
import { REFERENCE_ANALYZER_VERSION } from './reference-analysis.mjs';

const sha256Json = (value) => createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');

export const buildSemanticClassificationItems = (base, modules) => {
  if (!Array.isArray(modules)) fail('PROMPT_CATALOG_INVALID', '条件分支注册表缺少 modules');
  const automaticAssignments = new Map();
  const semanticItems = [];
  const semanticReferenceItems = [];
  for (const item of base.items) {
    const candidates = modules.filter((module) => {
      if (!module.scope.styles.includes(item.style)
        || !module.scope.assets.includes(item.asset)
        || !module.scope.referenceModes.includes(item.referenceMode)) return false;
      if (module.origin?.customTargetFields) return false;
      if (!module.templateBinding) return true;
      if (!item.promptPresetId || !item.customFieldSchemaFingerprint) return false;
      if (module.templateBinding.presetId !== item.promptPresetId) return false;
      return module.templateBinding.scopes.some((scope) =>
        scope.style === item.style
        && scope.asset === item.asset
        && scope.referenceMode === item.referenceMode
        && scope.schemaFingerprint === item.customFieldSchemaFingerprint);
    });
    if (!candidates.length) {
      automaticAssignments.set(item.key, {
        selectedConditionModuleIds: [],
        placeholderValues: item.placeholderPlan.map(({ field, occurrence, marker }) => ({
          field,
          occurrence,
          marker,
          value: item.productionNotes
        }))
      });
      continue;
    }
    const { referenceSnapshots, ...classificationItem } = item;
    semanticItems.push({
      ...classificationItem,
      referenceAnalyzerVersion: REFERENCE_ANALYZER_VERSION,
      candidateRegistryFingerprint: sha256Json(candidates),
      candidates: candidates.map(candidateForRequest)
    });
    semanticReferenceItems.push({ ...item, referenceSnapshots });
  }
  return Object.freeze({ automaticAssignments, semanticItems, semanticReferenceItems });
};
