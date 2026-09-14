const text = value => String(value ?? '').trim();

const entityKey = (asset, directory) => {
  const identity = asset.identity ?? {};
  if (identity.entityId) return `entity:${identity.entityId}`;
  const candidateId = identity.identityCandidateId ?? asset.candidateIds?.[0] ?? asset.draftAssetId;
  const binding = directory?.bindings?.find(item => item.candidateId === candidateId)
    ?? directory?.bindings?.find(item => asset.candidateIds?.includes(item.candidateId));
  return binding?.entityId ? `entity:${binding.entityId}` : `candidate:${candidateId}`;
};

const mergeIdentity = (left, right) => {
  if (!left) return right ? structuredClone(right) : left;
  if (!right) return structuredClone(left);
  if (left.entityId || left.visualId || left.decision === 'reuse') return structuredClone(left);
  return structuredClone(right);
};

const occurrenceKeys = (asset, candidateById) => (candidateById
  ? (asset.candidateIds ?? []).flatMap(candidateId => (candidateById.get(candidateId)?.occurrenceFacts ?? [])
    .map(fact => `${candidateId}:${fact.sourceSpan.startByte}:${fact.sourceSpan.endByte}`))
  : []);

// Human occurrence splits are deliberate. Only untouched rows with the same
// entity, category, production name and (when present) historical visual may
// be collapsed. This repairs stale drafts produced before directory visuals
// were canonicalized without undoing an explicit manual split.
export function normalizeReviewAssets(assets, directory = null, candidateById = null) {
  const result = [];
  const byKey = new Map();
  for (const source of assets ?? []) {
    const asset = structuredClone(source);
    const identity = asset.identity ?? {};
    const key = JSON.stringify([entityKey(asset, directory), asset.category, text(asset.assetName), identity.visualId ?? '', identity.visualVersion ?? 0]);
    const bucket = byKey.get(key) ?? [];
    // Two rows that both carry an explicit occurrence split are deliberate
    // manual decisions. An untouched row may still be folded into a row that
    // has a full selection (the stale-draft case), but two explicit splits
    // stay separate.
    const existing = bucket.find(item => !(item.occurrenceSelection && asset.occurrenceSelection));
    if (!existing) {
      bucket.push(asset);
      byKey.set(key, bucket);
      result.push(asset);
      continue;
    }
    existing.candidateIds = [...new Set([...(existing.candidateIds ?? []), ...(asset.candidateIds ?? [])])];
    if (existing.occurrenceSelection || asset.occurrenceSelection) {
      existing.occurrenceSelection = [...new Set([
        ...(existing.occurrenceSelection ?? occurrenceKeys(existing, candidateById)),
        ...(asset.occurrenceSelection ?? occurrenceKeys(asset, candidateById))
      ])];
    }
    if (existing.stateVisualSources?.length || asset.stateVisualSources?.length) {
      existing.stateVisualSources = [...(existing.stateVisualSources ?? []), ...(asset.stateVisualSources ?? [])];
    }
    existing.scriptSetting = [...new Set([existing.scriptSetting, asset.scriptSetting].map(text).filter(Boolean))].join('\n\n');
    if (Object.hasOwn(existing, 'productionNotes') || Object.hasOwn(asset, 'productionNotes')) {
      existing.productionNotes = existing.productionNotes || asset.productionNotes || '';
    }
    existing.identity = mergeIdentity(existing.identity, asset.identity);
    existing.importanceStale = Boolean(existing.importanceStale || asset.importanceStale);
  }
  return result;
}

// Older drafts can retain a local conflict whose two proposed rows have since
// been folded into one normalized asset. Keeping that conflict makes the
// review window ask the operator to compare an asset with itself. Remove only
// conflicts for which every proposed row resolves to the same normalized
// draft asset; conflicts involving two surviving assets remain reviewable.
export function normalizeReviewConflicts(localConflicts, assets) {
  if (!Array.isArray(localConflicts) || !localConflicts.length) return [];
  const assetByDraftId = new Map((assets ?? []).map(asset => [asset.draftAssetId, asset]));
  const assetForProposal = proposal => {
    if (!proposal || typeof proposal !== 'object') return null;
    if (proposal.draftAssetId && assetByDraftId.has(proposal.draftAssetId)) return assetByDraftId.get(proposal.draftAssetId);
    const candidateIds = new Set(proposal.candidateIds ?? []);
    return (assets ?? []).find(asset => [...candidateIds].some(id => asset.candidateIds?.includes(id))) ?? null;
  };
  return localConflicts.filter(conflict => {
    const proposals = Array.isArray(conflict.proposed) ? conflict.proposed : [];
    if (proposals.length === 0) return true;
    const resolved = proposals.map(assetForProposal);
    if (resolved.some(asset => !asset)) return true;
    if (new Set(resolved.map(asset => asset.draftAssetId)).size > 1) return true;
    // Rebase-generated single-row conflicts have no second side to compare;
    // they are the stale form of the same self-comparison. Keep a genuine
    // one-row conflict from another producer for normal manual review.
    if (proposals.length === 1 && !String(conflict.reviewRationale ?? '').startsWith('后续目录与人工修改相交')) return true;
    return false;
  });
}
