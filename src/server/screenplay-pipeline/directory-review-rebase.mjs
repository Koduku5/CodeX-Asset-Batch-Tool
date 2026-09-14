import { isDeepStrictEqual as same } from 'node:util';
import { jsonSha256 } from './episode-candidate-schema.mjs';

export function rebaseDirectoryReview({ current, baseline, incoming, directoryHash }) {
  const assets = [], localConflicts = structuredClone(current.localConflicts ?? []);
  const protectedIds = new Set([...current.deletedCandidateIds, ...(current.deletedOccurrenceKeys ?? []).map(key => key.split(':')[0])]);
  const conflict = (asset, fields, proposed) => localConflicts.push({
    caseId: `increment-${jsonSha256([directoryHash, asset.draftAssetId, fields]).slice(0, 24)}`,
    category: asset.category, candidateIds: [...asset.candidateIds],
    conflictTypes: [...new Set(fields.map(field => ({ assetName: 'name', category: 'category',
      identity: 'identity', scriptSetting: 'visual_form', candidateIds: 'identity' })[field]))],
    reviewRationale: `后续目录与人工修改相交：${fields.join('、')}。已保留人工内容。`, proposed: structuredClone(proposed)
  });
  for (const manual of current.assets) {
    const original = baseline.find(a => a.draftAssetId === manual.draftAssetId);
    if (original && same(original, manual)) continue;
    const next = incoming.find(a => a.draftAssetId === manual.draftAssetId);
    const merged = structuredClone(manual);
    if (!manual.occurrenceSelection && original && next && same(manual.candidateIds, original.candidateIds)
      && original.candidateIds.every(id => next.candidateIds.includes(id))) {
      const fields = [];
      for (const field of ['assetName', 'category', 'identity', 'scriptSetting']) {
        if (same(manual[field], original[field])) merged[field] = structuredClone(next[field]);
        else if (!same(next[field], original[field]) && !same(next[field], manual[field])) fields.push(field);
      }
      merged.candidateIds = [...next.candidateIds];
      if (fields.length) conflict(merged, fields, next);
    } else {
      const oldOwnership = baseline.filter(a => a.candidateIds.some(id => manual.candidateIds.includes(id)));
      const nextOwnership = incoming.filter(a => a.candidateIds.some(id => manual.candidateIds.includes(id)));
      if (!same(oldOwnership, nextOwnership)) conflict(merged, ['candidateIds'], nextOwnership);
    }
    merged.candidateIds.forEach(id => protectedIds.add(id));
    assets.push(merged);
  }
  for (const next of incoming) {
    const remaining = next.candidateIds.filter(id => !protectedIds.has(id));
    if (!remaining.length) continue;
    const value = structuredClone(next);
    value.candidateIds = remaining;
    if (assets.some(a => a.draftAssetId === value.draftAssetId)) value.draftAssetId += `-${jsonSha256(remaining).slice(0, 12)}`;
    assets.push(value);
  }
  return { assets, deletedCandidateIds: [...current.deletedCandidateIds], deletedOccurrenceKeys: current.deletedOccurrenceKeys ?? [], localConflicts };
}
