import { jsonSha256 } from './episode-candidate-schema.mjs';
import { IdentityReviewDraftStore } from './identity-review-store.mjs';
import { selectReviewCandidates } from './review-occurrence-selection.mjs';
import { projectDirectoryReviewSource } from './directory-review-source.mjs';
import { rebaseDirectoryReview } from './directory-review-rebase.mjs';
import { readEpisodeCandidateResults } from './episode-candidate-store.mjs';
import { projectWorkbenchPersonFacts } from '../production-workbench-person-facts.mjs';
import { normalizeReviewAssets } from './review-asset-normalization.mjs';

const reviewAssets = (directorySource, candidateById) => directorySource.groups.map(group => ({
  draftAssetId: `draft-${group.groupId}`,
  category: group.category,
  assetName: group.assetName,
  scriptSetting: [...new Set(group.candidateIds.map(id => candidateById.get(id)?.scriptSetting?.normalize('NFC').trim())
    .filter(Boolean))].join('\n\n'),
  ...(group.identity ? { identity: structuredClone(group.identity) } : {}),
  candidateIds: [...group.candidateIds]
}));

export function projectReviewedDraftOntoDirectory(draft, priorDirectory, directory) {
  const candidateById = new Map(directory.assertions.map(candidate => [candidate.candidateId, candidate]));
  const changed = rebaseDirectoryReview({
    current: draft,
    baseline: reviewAssets(projectDirectoryReviewSource(priorDirectory), candidateById),
    incoming: reviewAssets(projectDirectoryReviewSource(directory), candidateById),
    directoryHash: directory.revision
  });
  return { ...draft, ...changed, assets: normalizeReviewAssets(changed.assets, directory),
    sourceDirectory: { sourceFingerprint: directory.sourceFingerprint, directoryHash: directory.revision } };
}

export function reviewedEntityId(projectId, asset, directory, byCandidate) {
  const identity = asset.identity;
  const anchor = identity?.identityCandidateId ?? asset.candidateIds[0];
  const linked = directory.bindings.find(item => item.candidateId === anchor)?.entityId;
  const entity = directory.entities.find(item => item.entityId === linked);
  const originalAnchor = directory.bindings.find(item => item.entityId === linked)?.candidateId;
  if (identity?.entityId) return identity.entityId;
  if (!identity || !entity?.seriesEntityId && anchor === originalAnchor) return linked;
  return `entity-${jsonSha256([projectId, byCandidate.get(anchor)?.entity?.localId ?? anchor]).slice(0, 32)}`;
}

// Human entity ownership is projected from the current draft. Extraction facts
// remain immutable; facts follow only the candidates assigned to that entity.
export async function readReviewedDirectory(project, document, directory) {
  let draft = await new IdentityReviewDraftStore(project.projectRoot).readCurrent();
  if (!draft) return directory;
  if (draft.sourceDirectory.sourceFingerprint !== document.sourceFingerprint) {
    throw Object.assign(new Error('审核草稿来源不属于当前剧本'), { code: 'IDENTITY_REVIEW_SOURCE_INVALID' });
  }
  if (draft.sourceDirectory.directoryHash !== directory.revision) {
    const results = await readEpisodeCandidateResults(project.projectRoot, document);
    const priorDirectory = results.find(item => item.directory.revision === draft.sourceDirectory.directoryHash)?.directory;
    if (!priorDirectory) throw Object.assign(new Error('审核草稿来源目录不属于当前提交链'), { code: 'IDENTITY_REVIEW_SOURCE_INVALID' });
    draft = projectReviewedDraftOntoDirectory(draft, priorDirectory, directory);
  }
  const byCandidate = new Map(directory.assertions.map(candidate => [candidate.candidateId, candidate]));
  const rows = draft.assets.map(asset => {
    const entityId = reviewedEntityId(project.projectId, asset, directory, byCandidate);
    return { ...asset, entityId, entityName: directory.entities.find(item => item.entityId === entityId)?.name
      ?? byCandidate.get(asset.identity?.identityCandidateId ?? asset.candidateIds[0])?.entity?.name ?? asset.assetName };
  });
  const enriched = projectWorkbenchPersonFacts(rows, directory.assertions, document, null, directory);
  const quote = ({ sceneIndex, sourceSpan, text }) => ({ sceneIndex, sourceSpan, text });
  const entities = [...new Map(enriched.map(row => [row.entityId, {
    entityId: row.entityId, category: row.category, name: row.entityName, aliases: [],
    identityFacts: row.identityFacts.map(fact => ({ ...fact, evidence: fact.evidence.map(quote) })),
    relationships: row.relationships.map(fact => ({ ...fact, evidence: fact.evidence.map(quote) })),
    evidence: rows.filter(other => other.entityId === row.entityId).flatMap(other => other.candidateIds
      .flatMap(id => byCandidate.get(id)?.entity.evidence ?? []))
  }])).values()];
  return { ...directory, reviewRevision: draft.draftHash, entities,
    visuals: rows.map(row => ({ visualId: row.draftAssetId, entityId: row.entityId, category: row.category,
      occurrenceFacts: selectReviewCandidates(row, byCandidate).flatMap(candidate => candidate.occurrenceFacts
        .map(fact => ({ ...fact, episodeIndex: candidate.episodeIndex }))) })) };
}
