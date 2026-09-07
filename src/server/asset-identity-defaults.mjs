// Defaults belong to the extraction/import evidence. Manual editing is an
// override, not a prerequisite for every correctly identified entity.
export const applyImportedDefaults = (entities, rows) => {
  const groups = new Map();
  for (const row of rows) {
    const key = JSON.stringify([row.assetType, row.subjectName]);
    const group = groups.get(key) ?? []; group.push(row); groups.set(key, group);
  }
  for (const entity of entities) {
    const group = groups.get(JSON.stringify([entity.assetType, entity.subjectName])) ?? [];
    const confirmed = group.filter((row) => row.status === 'confirmed');
    if (entity.defaultSource === 'manual' && confirmed.some((row) => row.galleryStyleId === entity.defaultStyleId)) continue;
    const candidates = confirmed.filter((row) => row.defaultEvidence?.isDefault === true);
    entity.defaultStyleId = null;
    entity.defaultSource = null;
    entity.defaultReason = '来源尚未确认基础形态';
    if (group.some((row) => row.status !== 'confirmed') || candidates.length > 1) {
      entity.defaultReason = candidates.length > 1 ? '来源标记了多个基础形态，需确认' : '主体存在身份矛盾，需确认基础形态';
    } else if (candidates.length === 1) {
      entity.defaultStyleId = candidates[0].galleryStyleId;
      entity.defaultSource = candidates[0].defaultEvidence.source;
      entity.defaultReason = candidates[0].defaultEvidence.reason;
    }
  }
};
