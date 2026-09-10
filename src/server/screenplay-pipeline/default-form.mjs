import { fail } from './contracts.mjs';

export const unknownDefaultAssessment = (reason = '尚未确认基础形态', source = 'agent') => ({
  status: 'undetermined', reason, evidenceIds: [], source
});

export const validDefaultAssessment = value => Boolean(value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join('|') === 'evidenceIds|reason|source|status'
  && ['default', 'non_default', 'undetermined'].includes(value.status)
  && typeof value.reason === 'string' && value.reason.trim() && value.reason.length <= 2000
  && ['agent', 'manual'].includes(value.source)
  && Array.isArray(value.evidenceIds) && value.evidenceIds.every(id => typeof id === 'string' && id)
  && new Set(value.evidenceIds).size === value.evidenceIds.length);

const entityKey = asset => asset.identity?.entityId || asset.identity?.identityCandidateId || asset.candidateIds?.[0];

export function setDraftDefaultForm(assets, { identityCandidateId, draftAssetId }) {
  const anchor = assets.find(asset => asset.identity?.identityCandidateId === identityCandidateId);
  if (!anchor || anchor.identity?.decision === 'pending') fail('IDENTITY_REVIEW_COMMAND_INVALID', '请先确认默认形态所属实体');
  const relatives = assets.filter(asset => entityKey(asset) === entityKey(anchor) && asset.identity?.decision === 'new');
  if (!relatives.length || draftAssetId !== null && !relatives.some(asset => asset.draftAssetId === draftAssetId)) {
    fail('IDENTITY_REVIEW_COMMAND_INVALID', '默认形态只能选择该实体本季可编辑的新造型');
  }
  for (const asset of relatives) asset.defaultAssessment = {
    status: draftAssetId === null ? 'undetermined' : asset.draftAssetId === draftAssetId ? 'default' : 'non_default',
    reason: draftAssetId === null ? '人工保留基础形态待确认' : '人工修正基础形态', evidenceIds: [], source: 'manual'
  };
  return relatives.flatMap(asset => asset.candidateIds);
}

// A structural edit cannot carry an old choice onto a different identity or
// silently select one of two defaults. Read-only historical definitions stay put.
export function reconcileDraftDefaults(before, after) {
  const previous = new Map(before.map(asset => [asset.draftAssetId, asset]));
  for (const asset of after) {
    const old = previous.get(asset.draftAssetId);
    if (asset.identity?.decision === 'reuse') { delete asset.defaultAssessment; continue; }
    if (old && (entityKey(old) !== entityKey(asset)
      || JSON.stringify(old.candidateIds) !== JSON.stringify(asset.candidateIds))) {
      asset.defaultAssessment = unknownDefaultAssessment('实体或造型归属已修改，请重新核对基础形态', 'manual');
    }
  }
  const defaults = new Map();
  for (const asset of after.filter(asset => asset.identity?.decision === 'new' && asset.defaultAssessment?.status === 'default')) {
    const group = defaults.get(entityKey(asset)) ?? []; group.push(asset); defaults.set(entityKey(asset), group);
  }
  for (const group of defaults.values()) if (group.length > 1) {
    for (const asset of group) asset.defaultAssessment = unknownDefaultAssessment('实体归属调整后存在多个基础形态', 'manual');
  }
  return after;
}
