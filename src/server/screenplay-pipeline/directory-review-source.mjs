import { fail } from './contracts.mjs';
import { directoryPersonName } from './person-visual-name.mjs';

// An in-memory projection for review commands; it has no merge-stage status,
// partition file, or manufactured completion receipt.
export function projectDirectoryReviewSource(directory) {
  if (!directory) fail('IDENTITY_REVIEW_DIRECTORY_INCOMPLETE', '尚无已提交的单集目录');
  const groupsByKey = new Map();
  for (const visual of directory.visuals) {
    const entityBindings = directory.bindings.filter(binding => binding.entityId === visual.entityId);
    const entity = directory.entities.find(entity => entity.entityId === visual.entityId);
    const findings = directory.reviewCases.filter(item => item.category === 'narrative' ? false
      : visual.candidateIds.some(id => directory.assertions.some(candidate => candidate.candidateId === id
      && candidate.episodeIndex === item.episodeIndex)) && (item.category === 'people'
        ? ['characters', 'extras'].includes(visual.category) : item.category === 'scene_props'
        ? ['scenes', 'props'].includes(visual.category) : item.category === 'scenes'
        ? visual.category === 'scenes' : item.category === 'props'
        ? visual.category === 'props' : item.category === visual.category));
    const assertions = directory.assertions.filter(candidate => visual.candidateIds.includes(candidate.candidateId));
    const { assetName } = directoryPersonName(visual, entity, assertions);
    const group = { groupId: visual.visualId, category: visual.category, assetName,
      candidateIds: visual.candidateIds, referenceCandidateId: visual.candidateIds[0],
      identity: { identityCandidateId: entityBindings[0].candidateId, entityId: entity.seriesEntityId ?? '',
        visualId: visual.seriesVisual?.visualId ?? '', visualVersion: visual.seriesVisual?.version ?? 0,
        decision: visual.seriesVisual ? 'reuse' : 'new' },
      reviewReasons: [...new Set(findings.map(item => item.kind === 'classification_conflict' ? 'category' : 'identity'))],
      reviewRationale: findings.map(item => `第${item.episodeIndex}集 ${item.id}：${item.instruction}`).join('\n') };
    // Naming normalization cannot create a new identity/visual merge. Keep
    // the pre-normalization grouping key used by existing review receipts.
    const originalName = !visual.seriesVisual && ['characters', 'extras'].includes(visual.category) && assertions[0]
      ? `${entity.name}【${assertions[0].proposedName}】` : visual.assetName;
    const key = JSON.stringify([visual.entityId, visual.category, originalName.trim()]);
    const existing = groupsByKey.get(key);
    if (!existing) {
      groupsByKey.set(key, { ...group, candidateIds: [...group.candidateIds] });
      continue;
    }
    existing.candidateIds = [...new Set([...existing.candidateIds, ...group.candidateIds])];
    existing.reviewReasons = [...new Set([...existing.reviewReasons, ...group.reviewReasons])];
    existing.reviewRationale = [...new Set([existing.reviewRationale, group.reviewRationale].filter(Boolean))].join('\n');
  }
  const groups = [...groupsByKey.values()];
  return { sourceFingerprint: directory.sourceFingerprint, directoryHash: directory.revision,
    committedEpisodes: directory.committedEpisodes, groups, directory };
}
