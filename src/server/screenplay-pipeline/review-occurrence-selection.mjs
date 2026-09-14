import { fail } from './contracts.mjs';
import { jsonSha256 } from './episode-candidate-schema.mjs';

export const occurrenceKey = (candidateId, fact) => `${candidateId}:${fact.sourceSpan.startByte}:${fact.sourceSpan.endByte}`;
export const assetOccurrenceSelection = (asset, byId) => asset.occurrenceSelection ?? asset.candidateIds.flatMap(id =>
  (byId.get(id)?.occurrenceFacts ?? []).map(fact => occurrenceKey(id, fact)));

export function selectReviewCandidates(asset, byId) {
  const selected = new Set(assetOccurrenceSelection(asset, byId));
  return asset.candidateIds.map(id => byId.get(id)).filter(Boolean).map(candidate => {
    const occurrenceFacts = candidate.occurrenceFacts.filter(fact => selected.has(occurrenceKey(candidate.candidateId, fact)));
    const applies = quote => occurrenceFacts.some(fact => fact.sceneIndex === quote.sceneIndex
      && fact.sourceSpan.startByte < quote.sourceSpan.endByte && quote.sourceSpan.startByte < fact.sourceSpan.endByte);
    const scopes = (Array.isArray(candidate.visualScope) ? candidate.visualScope : [candidate.visualScope]).filter(Boolean)
      .map(scope => ({ ...scope, appliesTo: (scope.appliesTo ?? []).filter(applies),
        temporaryStates: (scope.temporaryStates ?? []).map(state => ({ ...state, evidence: state.evidence.filter(applies) }))
          .filter(state => state.evidence.length) })).filter(scope => scope.appliesTo.length || scope.temporaryStates.length);
    const originalStates = (Array.isArray(candidate.visualScope) ? candidate.visualScope : [candidate.visualScope])
      .flatMap(scope => scope?.temporaryStates ?? []);
    const stateEvidence = (asset.stateVisualSources ?? []).filter(source => source.candidateId === candidate.candidateId)
      .flatMap(source => originalStates[source.stateIndex]?.evidence ?? []).filter(applies);
    return { ...candidate, occurrenceFacts, ...(stateEvidence.length ? {
      visualDescription: [...new Set([candidate.visualDescription ?? '', ...stateEvidence.map(quote => quote.text)].filter(Boolean))].join('\n'),
      keyEvidence: [...(candidate.keyEvidence ?? []), ...stateEvidence]
    } : {}), ...(candidate.visualScope ? {
      visualScope: Array.isArray(candidate.visualScope) ? scopes : scopes[0] ?? { ...candidate.visualScope, appliesTo: [], temporaryStates: [] }
    } : {}) };
  }).filter(candidate => candidate.occurrenceFacts.length);
}

export function assertReviewOccurrenceOwnership(revision, byId) {
  const expected = new Set([...byId.values()].flatMap(candidate => candidate.occurrenceFacts.map(fact => occurrenceKey(candidate.candidateId, fact))));
  const assigned = new Set();
  const claim = key => {
    if (!expected.has(key) || assigned.has(key)) fail('IDENTITY_REVIEW_SOURCE_INVALID', '审核出场归属越界或重复');
    assigned.add(key);
  };
  for (const asset of revision.assets) {
    if (!asset.candidateIds.length || new Set(asset.candidateIds).size !== asset.candidateIds.length
      || asset.candidateIds.some(id => !byId.has(id))) fail('IDENTITY_REVIEW_SOURCE_INVALID', '审核候选引用无效');
    const selected = assetOccurrenceSelection(asset, byId);
    if (!selected.length || selected.some(key => !asset.candidateIds.some(id => key.startsWith(id + ':')))) {
      fail('IDENTITY_REVIEW_SOURCE_INVALID', '审核出场选择不属于资产');
    }
    selected.forEach(claim);
  }
  for (const id of revision.deletedCandidateIds) {
    if (!byId.has(id)) fail('IDENTITY_REVIEW_SOURCE_INVALID', '删除候选引用无效');
    byId.get(id).occurrenceFacts.forEach(fact => claim(occurrenceKey(id, fact)));
  }
  (revision.deletedOccurrenceKeys ?? []).forEach(claim);
  if (assigned.size !== expected.size) fail('IDENTITY_REVIEW_SOURCE_INVALID', '审核必须守恒所有来源出场');
}

export function separateReviewState(revision, command, operationId, byId) {
  const assets = structuredClone(revision.assets);
  const asset = assets.find(item => item.draftAssetId === command.draftAssetId);
  const candidate = byId.get(command.candidateId);
  const scopes = Array.isArray(candidate?.visualScope) ? candidate.visualScope : [candidate?.visualScope];
  const state = scopes.flatMap(scope => scope?.temporaryStates ?? [])[command.stateIndex];
  if (!asset || asset.identity?.decision === 'reuse' || !asset.candidateIds.includes(command.candidateId)
    || !Number.isSafeInteger(command.stateIndex) || !state || typeof command.assetName !== 'string' || !command.assetName.trim()) {
    fail('IDENTITY_REVIEW_COMMAND_INVALID', '单列当次状态须选择有原文的本季状态');
  }
  const all = assetOccurrenceSelection(asset, byId);
  const chosen = candidate.occurrenceFacts.filter(fact => state.evidence.some(quote => quote.sceneIndex === fact.sceneIndex
    && quote.sourceSpan.startByte < fact.sourceSpan.endByte && fact.sourceSpan.startByte < quote.sourceSpan.endByte))
    .map(fact => occurrenceKey(candidate.candidateId, fact)).filter(key => all.includes(key));
  if (!chosen.length) fail('IDENTITY_REVIEW_COMMAND_INVALID', '状态没有属于当前资产的出场');
  asset.occurrenceSelection = all.filter(key => !chosen.includes(key));
  asset.candidateIds = asset.candidateIds.filter(id => asset.occurrenceSelection.some(key => key.startsWith(id + ':')));
  const newAsset = { ...asset, draftAssetId: `draft-${jsonSha256([operationId, chosen]).slice(0, 24)}`,
    assetName: command.assetName.trim(), candidateIds: [candidate.candidateId], occurrenceSelection: chosen,
    stateVisualSources: [...(asset.stateVisualSources ?? []), { candidateId: candidate.candidateId, stateIndex: command.stateIndex }],
    importanceStale: true, scriptSetting: state.evidence.map(quote => quote.text).join('\n') };
  if (newAsset.identity) newAsset.identity = { ...newAsset.identity, decision: 'new', visualId: '', visualVersion: 0 };
  if (!asset.occurrenceSelection.length) assets.splice(assets.indexOf(asset), 1);
  assets.push(newAsset);
  return { assets, deletedCandidateIds: revision.deletedCandidateIds,
    deletedOccurrenceKeys: revision.deletedOccurrenceKeys ?? [],
    touchedCandidateIds: [candidate.candidateId], resolvedConflictTypes: ['visual_form'] };
}
