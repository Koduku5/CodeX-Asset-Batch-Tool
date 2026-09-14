import { fail } from './contracts.mjs';

export const visualScopeSchema = quote => ({ type: 'object', additionalProperties: false,
  required: ['basis', 'appliesTo', 'temporaryStates'], properties: {
    basis: { type: 'string', enum: ['observation', 'explicit_change', 'late_description', 'recollection', 'uncertain'] },
    appliesTo: { type: 'array', minItems: 1, maxItems: 1000, items: quote },
    temporaryStates: { type: 'array', maxItems: 100, items: { type: 'object', additionalProperties: false,
      required: ['state', 'evidence'], properties: { state: { type: 'string', minLength: 1, maxLength: 1000 },
        evidence: { type: 'array', minItems: 1, maxItems: 100, items: quote } } } }
  }
});

export function canonicalVisualScope(scope, locate) {
  if (Array.isArray(scope)) return scope.map(item => canonicalVisualScope(item, locate));
  // Standalone editing delimiters locate a narrative transition, not an asset.
  // Retain actual quoted occurrences and recollection basis; never manufacture
  // a replacement occurrence or strip a marker attached to real source prose.
  const located = scope.appliesTo.map(locate);
  const appliesTo = located.filter(quote => !/^【(?:插入闪回|闪回结束|回忆开始|回忆结束)】$/u.test(quote.text.trim()));
  if (!appliesTo.length) fail('EPISODE_VISUAL_SCOPE_INVALID', '闪回起止标记不能单独证明资产出场，须引用回忆中实际呈现场景或人物的原文。');
  return { basis: scope.basis, appliesTo,
    temporaryStates: scope.temporaryStates.map(item => ({ state: item.state.trim(), evidence: item.evidence.map(locate) })) };
}

const overlap = (left, right) => left.startByte < right.endByte && right.startByte < left.endByte;
export function directoryVisualObservations(candidate) {
  const scopes = Array.isArray(candidate.visualScope) ? candidate.visualScope : [candidate.visualScope];
  const unmatched = scopes.flatMap(scope => (scope?.appliesTo ?? []).filter(quote => !candidate.occurrenceFacts.some(fact =>
    fact.sceneIndex === quote.sceneIndex && overlap(fact.sourceSpan, quote.sourceSpan))));
  if (!scopes.length || scopes.some(scope => !scope?.appliesTo?.length) || unmatched.length) {
    fail('EPISODE_VISUAL_SCOPE_INVALID', `造型适用范围必须对应本候选的具体出场原文：${candidate.entity?.name ?? ''}【${candidate.proposedName}】 visualScope.appliesTo 与 occurrenceFacts 不一致。${unmatched.map(quote => `场${quote.sceneIndex}：${quote.text.slice(0, 240)}`).join('；')}。仅对真实出场同步补齐引用；非本造型适用位置应从appliesTo移除。`);
  }
  return scopes.map(scope => ({ candidateId: candidate.candidateId, episodeIndex: candidate.episodeIndex,
    description: candidate.visualDescription ?? '', evidence: candidate.keyEvidence ?? [], ...structuredClone(scope) }));
}

// Absence is not a negative assertion. Only explicitly applicable observations
// participate in a location projection; later descriptions are never backfilled.
export function projectDirectoryVisual(visual, { episodeIndex, sourceSpan }) {
  const observations = visual.observations.filter(item => item.episodeIndex === episodeIndex
    && item.appliesTo.some(quote => overlap(quote.sourceSpan, sourceSpan)));
  return { visualId: visual.visualId, entityId: visual.entityId, assetName: visual.assetName,
    visualDescription: [...new Set(observations.flatMap(item => item.description.split(/\r?\n/u)).filter(Boolean))].join('\n'),
    observations, temporaryStates: observations.flatMap(item => item.temporaryStates.filter(state =>
      state.evidence.some(quote => overlap(quote.sourceSpan, sourceSpan)))) };
}
