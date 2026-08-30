import { FormalAssetCatalog } from '../formal-asset-catalog.mjs';
import { fail, screenplayPipelinePaths } from './contracts.mjs';
import { readEpisodeCandidateResults } from './episode-candidate-store.mjs';
import {
  EPISODE_CANDIDATE_CATEGORY_TOKENS,
  jsonSha256
} from './episode-candidate-schema.mjs';
import { readMergeAttemptStates } from './merge-block-attempt-state.mjs';
import { readMergeBlocks } from './first-merge-block-state.mjs';
import { MergePartitionStore } from './first-merge-partition-store.mjs';
import { exactKeys, sameJson } from './first-merge-contracts.mjs';
import { assertPartitionChainForPlan } from './merge-block-runner.mjs';
import { IdentityReviewDraftStore } from './identity-review-store.mjs';
import { IdentitySealStore } from './identity-seal-store.mjs';

const CATEGORIES = ['characters', 'extras', 'scenes', 'props', 'creatures'];

const sourceReference = (partition) => ({
  revisionId: partition.revisionId,
  partitionHash: partition.partitionHash
});

const validatedPartitionInputs = (partition, candidateResults) => {
  const candidates = candidateResults.flatMap(({ candidates: values }) => values);
  const candidateById = new Map(candidates.map((candidate) => [candidate.candidateId, candidate]));
  const assigned = new Set();
  for (const group of partition.groups) {
    for (const candidateId of group.candidateIds) {
      const candidate = candidateById.get(candidateId);
      if (!candidate || candidate.category !== group.category || assigned.has(candidateId)) {
        fail('IDENTITY_REVIEW_SOURCE_INVALID', '审核来源候选与最终 partition 归属不一致');
      }
      assigned.add(candidateId);
    }
  }
  return { candidates, candidateById, candidateIds: assigned };
};

const initialAssets = (partition, candidateById) => partition.groups.map((group) => ({
  draftAssetId: `draft-${group.groupId}`,
  category: group.category,
  assetName: candidateById.get(group.referenceCandidateId).proposedName,
  candidateIds: [...group.candidateIds]
}));

const unresolvedCases = (partition, candidateById) => partition.groups.flatMap((group) => {
  const candidates = group.candidateIds.map((candidateId) => candidateById.get(candidateId));
  const conflictTypes = group.candidateIds.length > 1 ? ['identity'] : [];
  if (new Set(candidates.map(({ proposedName }) => proposedName)).size > 1) conflictTypes.push('name');
  if (new Set(candidates.map(({ visualForm }) => visualForm)).size > 1) conflictTypes.push('visual_form');
  conflictTypes.push('production_qualification');
  return [{
    caseId: `review-${group.groupId}`,
    category: group.category,
    candidateIds: [...group.candidateIds],
    conflictTypes,
    candidates: structuredClone(candidates)
  }];
});

const publicReview = (revision, partition, candidateById) => Object.freeze({
  sourceRevision: Object.freeze(sourceReference(partition)),
  draft: Object.freeze({
    reference: Object.freeze({ revisionId: revision.revisionId, draftHash: revision.draftHash }),
    parentReference: structuredClone(revision.parentReference),
    assets: structuredClone(revision.assets),
    deletedCandidateIds: [...revision.deletedCandidateIds],
    resolvedCaseIds: [...revision.resolvedCaseIds]
  }),
  unresolvedCases: Object.freeze(unresolvedCases(partition, candidateById).filter(({ caseId }) => (
    !revision.resolvedCaseIds.includes(caseId)
  )))
});

const loadReviewAuthority = async ({ projectRoot, document, maybeFault }) => {
  const blocks = await readMergeBlocks(projectRoot, document);
  if (blocks === null) fail('IDENTITY_REVIEW_MERGE_INCOMPLETE', '归并块计划尚未完整冻结');
  const [chain, attempts] = await Promise.all([
    new MergePartitionStore(projectRoot).readCommittedChain(),
    readMergeAttemptStates(projectRoot, blocks)
  ]);
  assertPartitionChainForPlan(chain, blocks, document);
  if (chain.length !== blocks.length || attempts.some((attempt) => attempt?.status === 'blocked')) {
    fail('IDENTITY_REVIEW_MERGE_INCOMPLETE', '全部归并块提交且无 blocked 后才能进入正式审核');
  }
  const partition = chain.at(-1);
  const candidateResults = await readEpisodeCandidateResults(projectRoot, document);
  const inputs = validatedPartitionInputs(partition, candidateResults);
  return {
    partition,
    ...inputs,
    store: new IdentityReviewDraftStore(projectRoot, { maybeFault })
  };
};

const assertCompleteOwnership = (revision, candidateIds) => {
  const owned = [
    ...revision.assets.flatMap((asset) => asset.candidateIds),
    ...revision.deletedCandidateIds
  ];
  if (owned.length !== candidateIds.size
    || new Set(owned).size !== owned.length
    || owned.some((candidateId) => !candidateIds.has(candidateId))) {
    fail('IDENTITY_REVIEW_SOURCE_INVALID', '审核 draft 必须守恒归属全部来源候选');
  }
};

const requireAsset = (assets, draftAssetId) => {
  const asset = assets.find((item) => item.draftAssetId === draftAssetId);
  if (!asset) fail('IDENTITY_REVIEW_SOURCE_INVALID', '审核命令引用了未知来源资产');
  return asset;
};

const generatedDraftAssetId = (operationId, offset, candidateIds) => (
  `draft-${jsonSha256({ operationId, offset, candidateIds }).slice(0, 24)}`
);

const applyCommand = (revision, command, operationId) => {
  const assets = structuredClone(revision.assets);
  const deletedCandidateIds = [...revision.deletedCandidateIds];
  let touchedCandidateIds;
  if (exactKeys(command, ['assetName', 'draftAssetId', 'type']) && command.type === 'rename') {
    const asset = requireAsset(assets, command.draftAssetId);
    if (typeof command.assetName !== 'string' || !command.assetName.trim()) {
      fail('IDENTITY_REVIEW_COMMAND_INVALID', '视觉资产名称不能为空');
    }
    asset.assetName = command.assetName.trim();
    touchedCandidateIds = [...asset.candidateIds];
  } else if (exactKeys(command, ['category', 'draftAssetId', 'type'])
    && command.type === 'change_category') {
    const asset = requireAsset(assets, command.draftAssetId);
    if (!CATEGORIES.includes(command.category)) {
      fail('IDENTITY_REVIEW_COMMAND_INVALID', '视觉资产类别无效');
    }
    asset.category = command.category;
    touchedCandidateIds = [...asset.candidateIds];
  } else if (exactKeys(command, ['assetName', 'draftAssetIds', 'type'])
    && command.type === 'merge') {
    if (!Array.isArray(command.draftAssetIds) || command.draftAssetIds.length < 2
      || new Set(command.draftAssetIds).size !== command.draftAssetIds.length
      || typeof command.assetName !== 'string' || !command.assetName.trim()) {
      fail('IDENTITY_REVIEW_COMMAND_INVALID', '合并命令字段无效');
    }
    const selected = command.draftAssetIds.map((draftAssetId) => requireAsset(assets, draftAssetId));
    touchedCandidateIds = selected.flatMap(({ candidateIds }) => candidateIds);
    if (new Set(selected.map(({ category }) => category)).size !== 1) {
      fail('IDENTITY_REVIEW_CATEGORY_CROSSOVER', '不同类别的视觉资产不能直接合并');
    }
    const insertion = Math.min(...selected.map((asset) => assets.indexOf(asset)));
    const selectedIds = new Set(command.draftAssetIds);
    assets.splice(0, assets.length, ...assets.filter(({ draftAssetId }) => !selectedIds.has(draftAssetId)));
    assets.splice(insertion, 0, {
      draftAssetId: selected[0].draftAssetId,
      category: selected[0].category,
      assetName: command.assetName.trim(),
      candidateIds: selected.flatMap(({ candidateIds }) => candidateIds)
    });
  } else if (exactKeys(command, ['assets', 'draftAssetId', 'type']) && command.type === 'split') {
    const source = requireAsset(assets, command.draftAssetId);
    touchedCandidateIds = [...source.candidateIds];
    if (!Array.isArray(command.assets) || command.assets.length < 2) {
      fail('IDENTITY_REVIEW_COMMAND_INVALID', '拆分/新建命令至少需要两个有来源结果');
    }
    const proposedIds = [];
    const replacements = command.assets.map((asset, offset) => {
      if (!exactKeys(asset, ['assetName', 'candidateIds', 'category'])
        || typeof asset.assetName !== 'string' || !asset.assetName.trim()
        || !CATEGORIES.includes(asset.category)
        || !Array.isArray(asset.candidateIds) || asset.candidateIds.length === 0) {
        fail('IDENTITY_REVIEW_COMMAND_INVALID', '拆分/新建结果字段无效或没有来源候选');
      }
      proposedIds.push(...asset.candidateIds);
      return {
        draftAssetId: generatedDraftAssetId(operationId, offset, asset.candidateIds),
        category: asset.category,
        assetName: asset.assetName.trim(),
        candidateIds: [...asset.candidateIds]
      };
    });
    if (proposedIds.length !== source.candidateIds.length
      || new Set(proposedIds).size !== proposedIds.length
      || !sameJson([...proposedIds].sort(), [...source.candidateIds].sort())) {
      fail('IDENTITY_REVIEW_SOURCE_INVALID', '拆分/新建只能完整重分配该资产已有来源候选');
    }
    const index = assets.indexOf(source);
    assets.splice(index, 1, ...replacements);
  } else if (exactKeys(command, ['draftAssetId', 'type']) && command.type === 'delete') {
    const asset = requireAsset(assets, command.draftAssetId);
    touchedCandidateIds = [...asset.candidateIds];
    assets.splice(assets.indexOf(asset), 1);
    deletedCandidateIds.push(...asset.candidateIds);
    deletedCandidateIds.sort();
  } else {
    fail('IDENTITY_REVIEW_COMMAND_INVALID', '审核公共命令结构或类型无效');
  }
  return { assets, deletedCandidateIds, touchedCandidateIds };
};

const assertReviewIsMutable = async (projectRoot) => {
  if (await new IdentitySealStore(projectRoot).readCurrent() !== null) {
    fail('IDENTITY_REVIEW_ALREADY_SEALED', '正式视觉资产身份已经封存，draft 不得继续修改');
  }
};

export const startIdentityReview = async ({ projectRoot, document, maybeFault }) => {
  const { partition, candidateById, store } = await loadReviewAuthority({
    projectRoot, document, maybeFault
  });
  const current = await store.readCurrent();
  if (current !== null) {
    if (!sameJson(current.sourcePartition, sourceReference(partition))) {
      fail('IDENTITY_REVIEW_SOURCE_INVALID', '审核 draft 不属于当前最终 partition');
    }
    return publicReview(current, partition, candidateById);
  }
  const assets = initialAssets(partition, candidateById);
  const operationId = `initialize-review-${partition.revisionId}`;
  const operationHash = jsonSha256({ type: 'initialize', sourcePartition: sourceReference(partition), assets });
  const revision = await store.publish({
    sourcePartition: sourceReference(partition),
    expectedCurrentRef: null,
    operationId,
    operationHash,
    assets,
    deletedCandidateIds: [],
    resolvedCaseIds: []
  });
  return publicReview(revision, partition, candidateById);
};

export const applyIdentityReviewCommand = async ({
  projectRoot, document, sourceRevision, operationId, command, maybeFault
}) => {
  if (typeof operationId !== 'string' || !operationId.trim()) {
    fail('INVALID_OPERATION_ID', '审核 operationId 格式无效');
  }
  await assertReviewIsMutable(projectRoot);
  const authority = await loadReviewAuthority({ projectRoot, document, maybeFault });
  const source = await authority.store.readRevision(sourceRevision);
  if (!sameJson(source.sourcePartition, sourceReference(authority.partition))) {
    fail('IDENTITY_REVIEW_SOURCE_INVALID', '审核命令来源 draft 不属于当前最终 partition');
  }
  assertCompleteOwnership(source, authority.candidateIds);
  const changed = applyCommand(source, command, operationId);
  assertCompleteOwnership(changed, authority.candidateIds);
  const resolvedCaseIds = new Set(source.resolvedCaseIds);
  for (const reviewCase of unresolvedCases(authority.partition, authority.candidateById)) {
    if (reviewCase.candidateIds.some((candidateId) => changed.touchedCandidateIds.includes(candidateId))) {
      resolvedCaseIds.add(reviewCase.caseId);
    }
  }
  const operationHash = jsonSha256({ type: 'command', sourceRevision, command });
  const revision = await authority.store.publish({
    sourcePartition: sourceReference(authority.partition),
    expectedCurrentRef: sourceRevision,
    operationId,
    operationHash,
    assets: changed.assets,
    deletedCandidateIds: changed.deletedCandidateIds,
    resolvedCaseIds: [...resolvedCaseIds].sort()
  });
  return publicReview(revision, authority.partition, authority.candidateById);
};

export const undoIdentityReview = async ({
  projectRoot, document, sourceRevision, operationId, maybeFault
}) => {
  if (typeof operationId !== 'string' || !operationId.trim()) {
    fail('INVALID_OPERATION_ID', '审核 operationId 格式无效');
  }
  await assertReviewIsMutable(projectRoot);
  const authority = await loadReviewAuthority({ projectRoot, document, maybeFault });
  const source = await authority.store.readRevision(sourceRevision);
  if (source.parentReference === null) {
    fail('IDENTITY_REVIEW_UNDO_UNAVAILABLE', '首个审核 draft revision 不能撤销');
  }
  const parent = await authority.store.readRevision(source.parentReference);
  assertCompleteOwnership(parent, authority.candidateIds);
  const operationHash = jsonSha256({ type: 'undo', sourceRevision });
  const revision = await authority.store.publish({
    sourcePartition: sourceReference(authority.partition),
    expectedCurrentRef: sourceRevision,
    operationId,
    operationHash,
    assets: parent.assets,
    deletedCandidateIds: parent.deletedCandidateIds,
    resolvedCaseIds: parent.resolvedCaseIds
  });
  return publicReview(revision, authority.partition, authority.candidateById);
};

const allocateFormalAssetIds = (plan, reservedAssetIds) => {
  const nextByCategory = new Map(CATEGORIES.map((category) => [category, 1]));
  for (const assetId of reservedAssetIds) {
    for (const category of CATEGORIES) {
      const token = EPISODE_CANDIDATE_CATEGORY_TOKENS[category];
      const match = new RegExp(`^${token}-([0-9]+)(?:-|$)`, 'u').exec(assetId);
      if (match) nextByCategory.set(category, Math.max(nextByCategory.get(category), Number(match[1]) + 1));
    }
  }
  return plan.map((asset) => {
    const ordinal = nextByCategory.get(asset.category);
    nextByCategory.set(asset.category, ordinal + 1);
    return {
      ...asset,
      assetId: `${EPISODE_CANDIDATE_CATEGORY_TOKENS[asset.category]}-${String(ordinal).padStart(3, '0')}`
    };
  });
};

export const sealIdentityReview = async ({
  projectRoot, document, sourceRevision, operationId, reviewMaybeFault, sealMaybeFault
}) => {
  if (typeof operationId !== 'string' || !operationId.trim()) {
    fail('INVALID_OPERATION_ID', 'seal operationId 格式无效');
  }
  const authority = await loadReviewAuthority({
    projectRoot, document, maybeFault: reviewMaybeFault
  });
  const source = await authority.store.readRevision(sourceRevision);
  const current = await authority.store.readCurrent();
  if (!sameJson(
    { revisionId: current?.revisionId, draftHash: current?.draftHash },
    sourceRevision
  )) {
    fail('IDENTITY_REVIEW_STALE_REVISION', 'seal source revision 已陈旧');
  }
  if (!sameJson(source.sourcePartition, sourceReference(authority.partition))) {
    fail('IDENTITY_REVIEW_SOURCE_INVALID', 'seal 来源 draft 不属于当前最终 partition');
  }
  assertCompleteOwnership(source, authority.candidateIds);
  const plan = source.assets.map((asset, offset) => ({
    draftAssetId: asset.draftAssetId,
    category: asset.category,
    assetName: asset.assetName,
    candidateIds: [...asset.candidateIds],
    appearanceCount: new Set(asset.candidateIds.map((candidateId) => (
      authority.candidateById.get(candidateId)?.episodeIndex
    ))).size,
    sourceOrder: offset + 1
  }));
  if (plan.some(({ appearanceCount, candidateIds }) => appearanceCount < 1 || candidateIds.length < 1)) {
    fail('IDENTITY_REVIEW_SOURCE_INVALID', '封存后的每个视觉资产必须关联至少一个已验证来源候选');
  }
  const catalog = new FormalAssetCatalog(screenplayPipelinePaths(projectRoot).formalAssetCatalog);
  const catalogCurrent = await catalog.readCurrent();
  const reservedAssetIds = catalogCurrent?.assets.map(({ assetId }) => assetId) ?? [];
  const planHash = jsonSha256({
    sourceRevision,
    sourcePartition: sourceReference(authority.partition),
    plan
  });
  const revision = await new IdentitySealStore(projectRoot, {
    maybeFault: sealMaybeFault
  }).seal({
    sourceDraft: sourceRevision,
    sourcePartition: sourceReference(authority.partition),
    operationId,
    planHash,
    allocateAssets: () => allocateFormalAssetIds(plan, reservedAssetIds)
  });
  return Object.freeze({
    reference: Object.freeze({ sealId: revision.sealId, sealHash: revision.sealHash }),
    sourceRevision: structuredClone(revision.sourceDraft),
    assets: structuredClone(revision.assets)
  });
};
