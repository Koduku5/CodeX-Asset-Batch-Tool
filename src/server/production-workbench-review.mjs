import { workbenchEvidence, workbenchIdentityEvidence } from './production-workbench-evidence.mjs';
import { projectIdentityReviewCases } from './screenplay-pipeline/identity-review-service.mjs';
import { createWorkbenchHistoricalEvidenceReader } from './production-workbench-historical-evidence.mjs';
import { duplicateReviewNames } from './screenplay-pipeline/identity-review-guards.mjs';

export const unavailableWorkbenchReview = () => ({ canEdit: false, canInitialize: false, sourceRevision: null, canUndo: false,
  cases: [], entityTargets: [] });

const reviewEntityKey = (asset, directory) => {
  if (asset.identity?.entityId) return `entity:${asset.identity.entityId}`;
  const candidateId = asset.identity?.identityCandidateId ?? asset.candidateIds?.[0];
  const binding = directory?.bindings?.find(item => item.candidateId === candidateId)
    ?? directory?.bindings?.find(item => asset.candidateIds?.includes(item.candidateId));
  return binding?.entityId ? `entity:${binding.entityId}` : candidateId ? `candidate:${candidateId}` : null;
};

export async function projectWorkbenchReview({ draft, unsealed, source, assets, frozen, catalog, sealed, workspaceRoot }) {
  if (!source.document || source.reason || !source.directorySource) return unavailableWorkbenchReview();
  const byId = new Map(source.candidates.map((candidate) => [candidate.candidateId, candidate]));
  const activeIds = new Set(unsealed.flatMap((asset) => asset.candidateIds));
  const resolved = new Set(draft?.resolvedConflictIds ?? []);
  const sourceCases = [...projectIdentityReviewCases(source.directorySource, byId), ...(draft?.localConflicts ?? [])];
  const historicalEvidence = createWorkbenchHistoricalEvidenceReader(workspaceRoot, frozen);
  const duplicateNames = duplicateReviewNames(unsealed);
  const cases = (await Promise.all(unsealed.map(async (asset) => {
    const namesakes = duplicateNames.get(asset.draftAssetId) ?? [];
    const currentEntityKey = reviewEntityKey(asset, source.directorySource?.directory);
    // Same entity + same production name is one visual, even when a stale
    // draft still contains more than one row. Never present those rows as a
    // comparison pair; that is the self-comparison shown in the workbench.
    const otherNamesakes = namesakes.filter(other => other.draftAssetId !== asset.draftAssetId
      && (!currentEntityKey || reviewEntityKey(other, source.directorySource?.directory) !== currentEntityKey));
    const nameComparison = otherNamesakes.find(other => other.candidateIds.some(id => asset.comparisonCandidateIds?.includes(id)))
      ?? otherNamesakes[0];
    const groups = source.directorySource.groups.filter((group) => group.candidateIds.some((id) => asset.candidateIds.includes(id)));
    const conflictTypes = [...new Set(sourceCases.filter((item) => item.candidateIds.some((id) => asset.candidateIds.includes(id)))
      .flatMap((item) => item.conflictTypes.filter((type) => !resolved.has(`${item.caseId}::${type}`)))
      .concat(asset.identity?.decision === 'pending' ? ['identity', 'visual_form'] : [], namesakes.length ? ['name'] : []))];
    if (!conflictTypes.length && !asset.comparisonCandidateIds?.length) return [];
    const ids = [...new Set([...asset.candidateIds, ...groups.flatMap((group) => group.candidateIds),
      ...(nameComparison?.candidateIds ?? []),
      ...(asset.identity?.identityCandidateId ? [asset.identity.identityCandidateId] : []),
      ...(asset.comparisonCandidateIds ?? [])])].filter((id) => activeIds.has(id));
    const owners = [...new Set(ids.map((id) => unsealed.find((item) => item.candidateIds.includes(id))).filter(Boolean))];
    const sides = owners.map((owner) => {
      const candidates = ids.filter((id) => owner.candidateIds.includes(id)).map((id) => byId.get(id)).filter(Boolean);
      if (!candidates.length) return null;
      const projected = assets.find((item) => item.draftAssetId === owner.draftAssetId);
      const identities = candidates.map((candidate) => workbenchIdentityEvidence(candidate, source.document));
      const identityEvidence = [...new Map(identities.flatMap((identity) => identity.identityEvidence)
        .map((quote) => [JSON.stringify(quote), quote])).values()];
      return { key: candidates[0].candidateId, candidateIds: candidates.map((candidate) => candidate.candidateId), draftAssetId: owner.draftAssetId,
        entityId: projected?.entityId ?? null, assetName: projected?.assetName ?? candidates[0].proposedName, category: owner.category,
        scriptSetting: [...new Set(candidates.map((candidate) => candidate.scriptSetting).filter(Boolean))].join('\n'),
        observedName: [...new Set(identities.map((identity) => identity.observedName))].join(' / '),
        identityFacts: projected?.identityFacts ?? [], relationships: projected?.relationships ?? [],
        identityEvidence, identityEvidenceUnavailableReason: identityEvidence.length ? null : identities[0].identityEvidenceUnavailableReason,
        ...workbenchEvidence({ asset: { candidateIds: candidates.map((candidate) => candidate.candidateId), importanceStale: owner.importanceStale },
          candidates, document: source.document, catalog }) };
    }).filter(Boolean);
    // An explicitly referenced historical entity is a real comparison target.
    // Its definition is shown without claiming that unverified archive text is
    // current-season evidence. No name search invents additional targets.
    const identity = asset.identity;
    if (identity?.entityId) {
      const historical = frozen?.snapshot?.visuals.filter((visual) => visual.entityId === identity.entityId
        && (!identity.visualId || visual.visualId === identity.visualId && visual.version === identity.visualVersion)) ?? [];
      for (const visual of historical) {
        const entity = frozen.snapshot.entities.find((item) => item.entityId === visual.entityId);
        const identityQuotes = await historicalEvidence({ evidenceIds: entity?.evidenceIds ?? [] });
        sides.push({ key: `historical:${visual.visualId}:${visual.version}`,
        candidateIds: [], draftAssetId: null, entityId: visual.entityId, assetName: visual.name, category: asset.category,
        observedName: entity?.name ?? visual.name, aliases: [], identityEvidence: identityQuotes.scriptEvidence,
        identityEvidenceUnavailableReason: identityQuotes.evidenceUnavailableReason,
        scriptSetting: visual.scriptSetting ?? '', ...await historicalEvidence(visual) });
      }
    }
    return [{ caseId: `workbench-${asset.draftAssetId}`, draftAssetIds: [...new Set(sides.map((side) => side.draftAssetId).filter(Boolean))],
      conflictTypes, sides, reviewRationale: [...new Set(groups.map(group => group.reviewRationale).filter(Boolean))].join('\n') || (namesakes.length
        ? '同类别存在同名造型。请核对原文：同一造型合并；不同对象或造型补充可辨识名称。' : null), comparisonUnavailableReason: sides.length < 2
        ? '原判断没有保存另一比较对象。请明确选择需要对照的条目，不按名称推测。' : null }];
  }))).flat();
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
    cases: sealed ? [] : [...cases, ...sourceCases.filter(item => !item.candidateIds.length
      && item.conflictTypes.some(type => !resolved.has(`${item.caseId}::${type}`))).map(item => ({ ...item,
        draftAssetIds: [], sides: [], comparisonUnavailableReason: item.reviewRationale }))], entityTargets: [...local.values(), ...historical] };
}
