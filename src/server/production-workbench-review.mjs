import { workbenchEvidence } from './production-workbench-evidence.mjs';
import { projectIdentityReviewCases } from './screenplay-pipeline/identity-review-service.mjs';

export const unavailableWorkbenchReview = () => ({ canEdit: false, canInitialize: false, sourceRevision: null, canUndo: false,
  cases: [], entityTargets: [] });

export function projectWorkbenchReview({ draft, unsealed, source, assets, frozen, catalog, sealed }) {
  if (!source.document || source.reason || !source.partition) return unavailableWorkbenchReview();
  const byId = new Map(source.candidates.map((candidate) => [candidate.candidateId, candidate]));
  const activeIds = new Set(unsealed.flatMap((asset) => asset.candidateIds));
  const resolved = new Set(draft?.resolvedConflictIds ?? []);
  const sourceCases = projectIdentityReviewCases(source.partition, byId);
  const cases = unsealed.flatMap((asset) => {
    const groups = source.partition.groups.filter((group) => group.candidateIds.some((id) => asset.candidateIds.includes(id)));
    const conflictTypes = [...new Set(sourceCases.filter((item) => item.candidateIds.some((id) => asset.candidateIds.includes(id)))
      .flatMap((item) => item.conflictTypes.filter((type) => !resolved.has(`${item.caseId}::${type}`)))
      .concat(asset.identity?.decision === 'pending' ? ['identity', 'visual_form'] : []))];
    if (!conflictTypes.length && !asset.comparisonCandidateIds?.length) return [];
    const ids = [...new Set([...asset.candidateIds, ...groups.flatMap((group) => group.candidateIds),
      ...(asset.identity?.identityCandidateId ? [asset.identity.identityCandidateId] : []),
      ...(asset.comparisonCandidateIds ?? [])])].filter((id) => activeIds.has(id));
    const sides = ids.map((id) => {
      const candidate = byId.get(id);
      const owner = unsealed.find((item) => item.candidateIds.includes(id));
      if (!candidate || !owner) return null;
      const projected = assets.find((item) => item.draftAssetId === owner.draftAssetId);
      return { key: candidate.candidateId, candidateIds: [candidate.candidateId], draftAssetId: owner.draftAssetId,
        entityId: projected?.entityId ?? null, assetName: candidate.proposedName, category: candidate.category,
        scriptSetting: candidate.scriptSetting,
        ...workbenchEvidence({ asset: { candidateIds: [id], importanceStale: owner.importanceStale },
          candidates: [candidate], document: source.document, catalog }) };
    }).filter(Boolean);
    // An explicitly referenced historical entity is a real comparison target.
    // Its definition is shown without claiming that unverified archive text is
    // current-season evidence. No name search invents additional targets.
    const identity = asset.identity;
    if (identity?.entityId) {
      const historical = frozen?.snapshot?.visuals.filter((visual) => visual.entityId === identity.entityId
        && (!identity.visualId || visual.visualId === identity.visualId && visual.version === identity.visualVersion)) ?? [];
      for (const visual of historical) sides.push({ key: `historical:${visual.visualId}:${visual.version}`,
        candidateIds: [], draftAssetId: null, entityId: visual.entityId, assetName: visual.name, category: asset.category,
        scriptSetting: visual.scriptSetting ?? '', occurrences: [], scriptEvidence: [], importanceEvidence: [],
        importance: { version: 1, level: null, status: 'unassessed', reason: '', focus: '', tags: [], evidenceLocations: [],
          assessmentId: null, source: 'model', stale: false },
        evidenceUnavailableReason: '历史来源定义；本季出场依据请查看当前候选。' });
    }
    return [{ caseId: `workbench-${asset.draftAssetId}`, draftAssetIds: [...new Set(sides.map((side) => side.draftAssetId).filter(Boolean))],
      conflictTypes, sides, comparisonUnavailableReason: sides.length < 2
        ? '原判断没有保存另一比较对象。请明确选择需要对照的条目，不按名称推测。' : null }];
  });
  const local = new Map();
  for (const row of assets) {
    const asset = unsealed.find((item) => item.draftAssetId === row.draftAssetId);
    if (!asset || asset.identity?.decision === 'pending') continue;
    const key = asset.identity?.entityId || asset.identity?.identityCandidateId || asset.candidateIds[0];
    const target = local.get(key) ?? { key: `local:${key}`, entityId: asset.identity?.entityId || null,
      identityCandidateId: asset.identity?.identityCandidateId ?? asset.candidateIds[0], entityName: row.entityName,
      category: row.category, draftAssetIds: [], visuals: [] };
    target.draftAssetIds.push(asset.draftAssetId); local.set(key, target);
  }
  const historical = (frozen?.snapshot?.entities ?? []).map((entity) => ({ key: `historical:${entity.entityId}`,
    entityId: entity.entityId, identityCandidateId: null, entityName: entity.name, category: entity.category, draftAssetIds: [],
    visuals: (frozen.snapshot.visuals ?? []).filter((visual) => visual.entityId === entity.entityId && !visual.retired)
      .map((visual) => ({ visualId: visual.visualId, visualVersion: visual.version, assetName: visual.name,
        scriptSetting: visual.scriptSetting ?? '', productionNotes: visual.productionNotes ?? '', isDefault: Boolean(visual.isDefault) })) }));
  return { canEdit: !sealed && Boolean(draft), canInitialize: !sealed && !draft
      && source.episodeResultCount === source.document.episodes.length && activeIds.size === byId.size
      && [...activeIds].every((id) => byId.has(id)),
    sourceRevision: draft ? { revisionId: draft.revisionId, draftHash: draft.draftHash } : null,
    canUndo: !sealed && Boolean(draft && (Object.hasOwn(draft, 'undoReference') ? draft.undoReference : draft.parentReference)),
    cases: sealed ? [] : cases, entityTargets: [...local.values(), ...historical] };
}
