import { fail } from './contracts.mjs';
import { exactKeys } from './first-merge-contracts.mjs';
import { compatibleActorSubjects } from './actor-classification.mjs';
import { assetOccurrenceSelection } from './review-occurrence-selection.mjs';

// Draft ownership carries explicit category corrections. Extraction evidence is
// immutable and remains the authority only when validating the original partition.
export const reviewAnchorMatchesCategory = (assets, candidateById, candidateId, category) => Boolean(
  candidateById.has(candidateId) && assets.some((asset) => asset.category === category
    && asset.candidateIds.includes(candidateId))
);

const requireAsset = (assets, id) => {
  const asset = assets.find((item) => item.draftAssetId === id);
  if (!asset) fail('IDENTITY_REVIEW_SOURCE_INVALID', '关系操作引用了不存在的本季条目');
  return asset;
};
const independent = (asset) => ({ identityCandidateId: asset.candidateIds[0], entityId: '',
  visualId: '', visualVersion: 0, decision: 'new' });
const assertCompatible = (assets, byCandidate) => {
  if (new Set(assets.map((item) => item.category)).size !== 1
    || !compatibleActorSubjects(assets.flatMap((asset) => asset.candidateIds.map((id) => byCandidate.get(id))))) {
    fail('IDENTITY_REVIEW_CATEGORY_CROSSOVER', '不同类别或群体与个体不能归入同一实体');
  }
};
export const assertReuseWritable = (asset) => {
  if (asset.identity?.decision === 'reuse') fail('IDENTITY_REVIEW_REUSE_READONLY', '复用来源定义只读；请先纠正本季引用关系，再修改本季新造型。');
};

// Re-anchor the remaining local entity if its representative is detached.
// All touched identities stay in one existing draft revision and undo together.
export const detachReviewEntity = (assets, asset) => {
  const old = asset.identity;
  if (old && !old.entityId) {
    const relatives = assets.filter((item) => item !== asset && item.identity?.identityCandidateId === old.identityCandidateId
      && !item.identity.entityId);
    if (relatives.length && asset.candidateIds.includes(old.identityCandidateId)) {
      const anchor = relatives[0].candidateIds[0];
      relatives.forEach((item) => { item.identity.identityCandidateId = anchor; item.importanceStale = true; });
    }
  }
  asset.identity = independent(asset);
  asset.importanceStale = true;
};

export function applyReviewRelationshipCommand(revision, command, candidateById, choices) {
  if (!['keep_independent', 'assign_entity', 'detach_entity', 'merge_duplicate', 'compare'].includes(command?.type)) return null;
  const assets = structuredClone(revision.assets);
  let touched;
  if (command.type === 'keep_independent' && exactKeys(command, ['type', 'draftAssetIds'])) {
    if (!Array.isArray(command.draftAssetIds) || !command.draftAssetIds.length
      || new Set(command.draftAssetIds).size !== command.draftAssetIds.length) fail('IDENTITY_REVIEW_COMMAND_INVALID', '请选择要保持独立的本季条目');
    touched = command.draftAssetIds.map((id) => requireAsset(assets, id));
    touched.forEach((asset) => detachReviewEntity(assets, asset));
  } else if (command.type === 'detach_entity' && exactKeys(command, ['type', 'draftAssetId'])) {
    const asset = requireAsset(assets, command.draftAssetId);
    detachReviewEntity(assets, asset); touched = [asset];
  } else if (command.type === 'assign_entity' && (exactKeys(command, ['type', 'draftAssetId', 'targetDraftAssetId'])
    || exactKeys(command, ['type', 'draftAssetId', 'entityId']))) {
    const asset = requireAsset(assets, command.draftAssetId);
    let identity;
    if (command.targetDraftAssetId) {
      const target = requireAsset(assets, command.targetDraftAssetId);
      if (target === asset) fail('IDENTITY_REVIEW_COMMAND_INVALID', '请选择另一条目所属的实体');
      assertCompatible([asset, target], candidateById);
      if (target.identity?.decision === 'pending') fail('IDENTITY_REVIEW_COMMAND_INVALID', '目标实体尚未确认，请先处理其身份');
      if (asset.identity?.identityCandidateId !== target.identity?.identityCandidateId
        || asset.identity?.entityId !== target.identity?.entityId) detachReviewEntity(assets, asset);
      identity = { ...independent(asset), identityCandidateId: target.identity?.identityCandidateId ?? target.candidateIds[0],
        entityId: target.identity?.entityId ?? '' };
    } else {
      const entity = choices?.entities.find((item) => item.entityId === command.entityId && item.category === asset.category);
      if (!entity) fail('SERIES_ENTITY_INVALID', '目标实体不属于当前已确认系列快照');
      detachReviewEntity(assets, asset);
      identity = { ...independent(asset), entityId: entity.entityId };
    }
    // Assignment changes an entity relationship, never combines visual forms.
    asset.identity = identity; asset.importanceStale = true; touched = [asset];
  } else if (command.type === 'merge_duplicate' && exactKeys(command, ['type', 'draftAssetIds', 'keepDraftAssetId'])) {
    if (!Array.isArray(command.draftAssetIds) || command.draftAssetIds.length < 2
      || new Set(command.draftAssetIds).size !== command.draftAssetIds.length
      || !command.draftAssetIds.includes(command.keepDraftAssetId)) fail('IDENTITY_REVIEW_COMMAND_INVALID', '请选择重复造型并明确保留其中一项');
    const selected = command.draftAssetIds.map((id) => requireAsset(assets, id));
    assertCompatible(selected, candidateById);
    const kept = requireAsset(assets, command.keepDraftAssetId);
    selected.filter((asset) => asset !== kept).forEach((asset) => {
      if (asset.identity?.identityCandidateId !== kept.identity?.identityCandidateId
        || asset.identity?.entityId !== kept.identity?.entityId) detachReviewEntity(assets, asset);
    });
    const insertion = Math.min(...selected.map((asset) => assets.indexOf(asset)));
    const occurrences = selected.flatMap(asset => assetOccurrenceSelection(asset, candidateById));
    kept.candidateIds = [...new Set(selected.flatMap((asset) => asset.candidateIds))];
    kept.occurrenceSelection = occurrences;
    if (selected.some(asset => asset.stateVisualSources)) kept.stateVisualSources = selected.flatMap(asset => asset.stateVisualSources ?? []);
    kept.identity ??= independent(kept);
    kept.importanceStale = true;
    assets.splice(0, assets.length, ...assets.filter((asset) => !selected.includes(asset)));
    assets.splice(insertion, 0, kept); touched = [kept];
  } else if (command.type === 'compare' && exactKeys(command, ['type', 'draftAssetId', 'otherDraftAssetId'])) {
    const asset = requireAsset(assets, command.draftAssetId);
    const other = requireAsset(assets, command.otherDraftAssetId);
    if (asset === other) fail('IDENTITY_REVIEW_COMMAND_INVALID', '请选择另一条目进行对照');
    asset.comparisonCandidateIds = [...other.candidateIds];
    return { assets, deletedCandidateIds: [...revision.deletedCandidateIds], deletedOccurrenceKeys: revision.deletedOccurrenceKeys ?? [], touchedCandidateIds: [], resolvedConflictTypes: [] };
  } else fail('IDENTITY_REVIEW_COMMAND_INVALID', '关系操作字段无效');
  for (const asset of assets) if (asset.identity && !reviewAnchorMatchesCategory(assets, candidateById, asset.identity.identityCandidateId, asset.category)) {
    fail('IDENTITY_REVIEW_COMMAND_INVALID', '实体代表候选类别与条目不一致');
  }
  return { assets, deletedCandidateIds: [...revision.deletedCandidateIds],
    deletedOccurrenceKeys: revision.deletedOccurrenceKeys ?? [],
    touchedCandidateIds: touched.flatMap((asset) => asset.candidateIds), resolvedConflictTypes: ['identity', 'visual_form', 'name'] };
}
