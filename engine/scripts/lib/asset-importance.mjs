// Shared presentation contract. Source evidence stays in the narrative catalog.
export const IMPORTANCE_LEVELS = Object.freeze(['core', 'important', 'general', 'minor']);
export const IMPORTANCE_LABELS = Object.freeze({ core: '核心', important: '重要', general: '一般', minor: '次要' });
export const IMPORTANCE_STATUSES = Object.freeze(['unassessed', 'assessed', 'needs_review', 'failed']);
export const IMPORTANCE_STATUS_LABELS = Object.freeze({
  unassessed: '未评估', assessed: '已评估', needs_review: '待复核', failed: '评估失败'
});
export const IMPORTANCE_TAGS = Object.freeze(['关键转折', '高潮／结局', '伏笔／线索兑现', '身份／关系揭示', '情感关键点']);
export const emptyImportance = () => ({
  version: 1, level: null, status: 'unassessed', reason: '', tags: [], focus: '',
  evidenceLocations: [], assessmentId: null, source: 'external', stale: false
});
export function validateImportance(value) {
  const keys = Object.keys(emptyImportance()).sort().join('|');
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).filter(key => key !== 'computation').sort().join('|') !== keys || value.version !== 1
    || ![null, ...IMPORTANCE_LEVELS].includes(value.level)
    || !IMPORTANCE_STATUSES.includes(value.status)
    || !['model', 'program', 'external'].includes(value.source) || typeof value.stale !== 'boolean'
    || value.source === 'program' && (!value.computation || value.computation.ruleVersion !== 'protagonist-appearance-v1'
      || !value.computation.directoryRevision || !value.computation.protagonistRevision)
    || (value.assessmentId !== null && (typeof value.assessmentId !== 'string' || !value.assessmentId))
    || !['reason', 'focus'].every((key) => typeof value[key] === 'string' && value[key].length <= 4000)
    || !Array.isArray(value.tags) || new Set(value.tags).size !== value.tags.length
    || !value.tags.every((tag) => IMPORTANCE_TAGS.includes(tag))
    || !Array.isArray(value.evidenceLocations)
    || !value.evidenceLocations.every((item) => typeof item === 'string' && item.length <= 500)
    || (value.status === 'assessed' && (!value.level || !value.reason.trim()))
    || (['failed', 'unassessed'].includes(value.status) && value.level !== null)) {
    throw new TypeError('剧情重要性字段无效');
  }
  return value;
}
export const effectiveImportanceLevel = (value) => value?.level ?? null;
export const effectiveImportanceReason = (value) => value?.reason || '';
export function compareAssetImportance(left, right) {
  const rank = (asset) => {
    const index = IMPORTANCE_LEVELS.indexOf(effectiveImportanceLevel(asset.importance));
    return index < 0 ? IMPORTANCE_LEVELS.length : index;
  };
  return rank(left) - rank(right)
    || (right.appearanceCount ?? -1) - (left.appearanceCount ?? -1)
    || (left.sourceOrder ?? 0) - (right.sourceOrder ?? 0)
    || left.assetId.localeCompare(right.assetId);
}
export const importanceWorkbookCells = (value = emptyImportance()) => [
  IMPORTANCE_LABELS[effectiveImportanceLevel(value)] ?? '',
  `${IMPORTANCE_STATUS_LABELS[value.status]}${value.stale ? '（依据已变化）' : ''}${value.source === 'external' ? '（外部来源）' : ''}`,
  effectiveImportanceReason(value), value.focus
];
export const IMPORTANCE_HEADERS = Object.freeze(['剧情重要性', '评估状态', '重要原因', '制作关注点']);
