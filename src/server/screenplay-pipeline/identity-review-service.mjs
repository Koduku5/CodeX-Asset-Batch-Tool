import { assertReviewOccurrenceOwnership, separateReviewState, selectReviewCandidates, assetOccurrenceSelection } from './review-occurrence-selection.mjs';
import { projectDirectoryReviewSource } from './directory-review-source.mjs';
import { rebaseDirectoryReview } from './directory-review-rebase.mjs';
import { readDirectoryImportance } from './directory-importance-service.mjs';
import { fail, screenplayPipelinePaths } from './contracts.mjs';
import { validAssetIdentity } from './asset-identity-contract.mjs';
import { canAssignCandidateCategory, compatibleActorSubjects } from './actor-classification.mjs';
import { readEpisodeCandidateResults } from './episode-candidate-store.mjs';
import {
  EPISODE_CANDIDATE_CATEGORIES,
  jsonSha256
} from './episode-candidate-schema.mjs';
import {
  allocateFormalAssetPublication,
  sourceSeasonForIdentity,
  occurrenceFactsForCandidates
} from './asset-seal-projection.mjs';
import { exactKeys, MERGE_REVIEW_REASONS, sameJson } from './first-merge-contracts.mjs';
import { IdentityReviewDraftStore } from './identity-review-store.mjs';
import { IdentitySealStore } from './identity-seal-store.mjs';
import { assertDistinctReviewNames, assertReviewIsMutable } from './identity-review-guards.mjs';
import { withIdentityReviewOwner } from './merge-lock-execution.mjs';
import { readSeriesNumberingContext } from './series-run.mjs';
import { applyReviewRelationshipCommand, assertReuseWritable, detachReviewEntity, reviewAnchorMatchesCategory } from './identity-review-relations.mjs';
import { readReviewSeriesSource, assertReviewSeriesIdentity } from './identity-review-series-source.mjs';

const ALL_REVIEW_CONFLICT_TYPES = MERGE_REVIEW_REASONS;

const sourceReference = (directorySource) => ({
  sourceFingerprint: directorySource.sourceFingerprint,
  directoryHash: directorySource.directoryHash
});

const validatedDirectoryInputs = (directorySource, candidateResults) => {
  const candidates = candidateResults.flatMap(({ candidates: values }) => values);
  const candidateById = new Map(candidates.map((candidate) => [candidate.candidateId, candidate]));
  const assigned = new Set();
  for (const group of directorySource.groups) {
    if (!Array.isArray(group.candidateIds) || group.candidateIds.length === 0
      || !group.candidateIds.includes(group.referenceCandidateId)) {
      fail('IDENTITY_REVIEW_SOURCE_INVALID', '审核来源 directorySource group 或代表候选无效');
    }
    for (const candidateId of group.candidateIds) {
      const candidate = candidateById.get(candidateId);
      if (!candidate || !(group.identity ? canAssignCandidateCategory(candidate, group.category)
        : candidate.category === group.category) || assigned.has(candidateId)) {
        fail('IDENTITY_REVIEW_SOURCE_INVALID', '审核来源候选与最终 directorySource 归属不一致');
      }
      assigned.add(candidateId);
    }
    if (group.identity && (!canAssignCandidateCategory(candidateById.get(group.identity.identityCandidateId), group.category)
      || !compatibleActorSubjects([candidateById.get(group.identity.identityCandidateId),
        ...group.candidateIds.map((id) => candidateById.get(id))]))) {
      fail('IDENTITY_REVIEW_SOURCE_INVALID', '审核来源实体与类别不兼容');
    }
  }
  if (assigned.size !== candidates.length) {
    fail('IDENTITY_REVIEW_SOURCE_INVALID', '最终 directorySource 必须守恒归属全部已验证候选');
  }
  return { candidates, candidateById, candidateIds: assigned };
};

const combinedScriptSetting = (candidates) => [...new Set(candidates
  .map(({ scriptSetting }) => (
    typeof scriptSetting === 'string' ? scriptSetting.normalize('NFC').trim() : ''
  ))
  .filter(Boolean))]
  .join('\n\n');

const initialAssets = (directorySource, candidateById) => directorySource.groups.map((group) => {
  const candidates = group.candidateIds.map((candidateId) => candidateById.get(candidateId));
    return {
      draftAssetId: `draft-${group.groupId}`,
      category: group.category,
      assetName: group.assetName,
      scriptSetting: combinedScriptSetting(candidates),
      ...(group.identity ? { identity: structuredClone(group.identity) } : {}),
    candidateIds: [...group.candidateIds]
  };
});

const unresolvedCases = (directorySource, candidateById) => {
  return [...directorySource.groups.map((group) => {
    const candidates = group.candidateIds.map((candidateId) => candidateById.get(candidateId));
    const conflictTypes = [...(Array.isArray(group.reviewReasons) ? group.reviewReasons : [])];
    if (!group.identity && new Set(candidates.map(({ proposedName }) => proposedName)).size > 1
      && !conflictTypes.includes('name')) conflictTypes.push('name');
    const detailedAppearances = new Set(
      candidates.map(({ scriptSetting }) => scriptSetting).filter(Boolean)
    );
    if (!group.identity && detailedAppearances.size > 1) {
      if (!conflictTypes.includes('visual_form')) conflictTypes.push('visual_form');
    }
    return {
      caseId: `review-${group.groupId}`,
      ...(group.reviewRationale ? { reviewRationale: group.reviewRationale } : {}),
      category: group.category,
      candidateIds: [...group.candidateIds],
      conflictTypes: conflictTypes.sort((left, right) => (
        ALL_REVIEW_CONFLICT_TYPES.indexOf(left) - ALL_REVIEW_CONFLICT_TYPES.indexOf(right)
      )),
      candidates: structuredClone(candidates)
    };
  }), ...directorySource.directory.reviewCases.filter(item => item.category === 'narrative').map(item => ({
    caseId: `narrative-${item.episodeIndex}-${item.id}`, category: 'narrative', candidateIds: [], candidates: [],
    conflictTypes: ['narrative'], reviewRationale: item.instruction, evidence: item.evidence
  }))];
};

const conflictId = (caseId, conflictType) => `${caseId}::${conflictType}`;
export { unresolvedCases as projectIdentityReviewCases };

const pendingBindings = (revision, directorySource, candidateById) => directorySource.groups.some((group) => group.identity)
  ? revision.assets.filter((asset) => !asset.identity || asset.identity.decision === 'pending').map((asset) => ({
      caseId: `binding-${asset.draftAssetId}`, category: asset.category, candidateIds: asset.candidateIds,
      conflictTypes: ['identity', 'visual_form'], candidates: asset.candidateIds.map((id) => candidateById.get(id))
    })) : [];

const publicReview = (revision, directorySource, candidateById) => Object.freeze({
  sourceRevision: Object.freeze(sourceReference(directorySource)),
  candidates: structuredClone([...candidateById.values()]),
  draft: Object.freeze({
    reference: Object.freeze({ revisionId: revision.revisionId, draftHash: revision.draftHash }),
    parentReference: structuredClone(revision.parentReference),
    assets: structuredClone(revision.assets),
    deletedCandidateIds: [...revision.deletedCandidateIds],
    resolvedConflictIds: [...revision.resolvedConflictIds]
  }),
  unresolvedCases: Object.freeze([...pendingBindings(revision, directorySource, candidateById), ...[...unresolvedCases(directorySource, candidateById), ...revision.localConflicts].flatMap((reviewCase) => {
    const conflictTypes = reviewCase.conflictTypes.filter((conflictType) => (
      !revision.resolvedConflictIds.includes(conflictId(reviewCase.caseId, conflictType))
    ));
    return conflictTypes.length === 0 ? [] : [{ ...reviewCase, conflictTypes }];
  })])
});

const reviewAssetShape = (asset) => ({
  draftAssetId: asset.draftAssetId,
  category: asset.category,
  candidateIds: [...asset.candidateIds].sort(),
  assetName: asset.assetName,
  identity: asset.identity ?? null,
  comparisonCandidateIds: [...(asset.comparisonCandidateIds ?? [])].sort()
});

const reviewMutation = (before, after, operationId) => {
  const beforeByKey = new Map(before.assets.map(asset => [asset.draftAssetId, asset]));
  const afterByKey = new Map(after.assets.map(asset => [asset.draftAssetId, asset]));
  const addedKeys = [...afterByKey.keys()].filter(key => !beforeByKey.has(key));
  const removedKeys = [...beforeByKey.keys()].filter(key => !afterByKey.has(key));
  const changedKeys = [...afterByKey].flatMap(([key, asset]) => {
    const previous = beforeByKey.get(key);
    return !previous || !sameJson(reviewAssetShape(previous), reviewAssetShape(asset)) ? [key] : [];
  });
  const keyMappings = [...beforeByKey].map(([fromKey, asset]) => {
    const direct = afterByKey.has(fromKey) ? [fromKey] : [];
    const candidateIds = new Set(asset.candidateIds);
    const overlaps = direct.length ? direct : [...afterByKey.values()]
      .filter(next => next.candidateIds.some(candidateId => candidateIds.has(candidateId)))
      .map(next => next.draftAssetId);
    const toKeys = [...new Set(overlaps)].sort();
    return { fromKey, toKey: toKeys.length === 1 ? toKeys[0] : null,
      ambiguous: toKeys.length > 1, toKeys };
  });
  return Object.freeze({ schemaVersion: 1, operationId,
    sourceRevision: Object.freeze({ revisionId: before.revisionId, draftHash: before.draftHash }),
    targetRevision: Object.freeze({ revisionId: after.revisionId, draftHash: after.draftHash }),
    addedKeys: Object.freeze(addedKeys.sort()), removedKeys: Object.freeze(removedKeys.sort()),
    changedKeys: Object.freeze(changedKeys.sort()), keyMappings: Object.freeze(keyMappings) });
};

const loadReviewAuthority = async ({ projectRoot, document, maybeFault }) => {
  const candidateResults = await readEpisodeCandidateResults(projectRoot, document);
  const directory = candidateResults.at(-1)?.directory;
  const directorySource = projectDirectoryReviewSource(directory);
  const inputs = validatedDirectoryInputs(directorySource, candidateResults);
  return { directorySource, ...inputs, candidateResults,
    store: new IdentityReviewDraftStore(projectRoot, { maybeFault }) };

};

const assertCompleteOwnership = assertReviewOccurrenceOwnership;

const requireAsset = (assets, draftAssetId) => {
  const asset = assets.find((item) => item.draftAssetId === draftAssetId);
  if (!asset) fail('IDENTITY_REVIEW_SOURCE_INVALID', '审核命令引用了未知来源资产');
  return asset;
};

const generatedDraftAssetId = (operationId, offset, candidateIds) => (
  `draft-${jsonSha256({ operationId, offset, candidateIds }).slice(0, 24)}`
);

const applyCommand = (revision, command, operationId, candidateById, choices) => {
  if (command?.type === 'separate_state' && exactKeys(command, ['type', 'draftAssetId', 'candidateId', 'stateIndex', 'assetName'])) return separateReviewState(revision, command, operationId, candidateById);
  const relationship = applyReviewRelationshipCommand(revision, command, candidateById, choices);
  if (relationship) return relationship;
  const assets = structuredClone(revision.assets);
  const deletedCandidateIds = [...revision.deletedCandidateIds];
  const deletedOccurrenceKeys = [...(revision.deletedOccurrenceKeys ?? [])];
  let touchedCandidateIds;
  let resolvedConflictTypes;
  if (exactKeys(command, ['draftAssetId', 'identity', 'type']) && command.type === 'set_identity') {
    const asset = requireAsset(assets, command.draftAssetId);
    if (!validAssetIdentity(command.identity)
      || !reviewAnchorMatchesCategory(assets, candidateById, command.identity.identityCandidateId, asset.category)
      || !compatibleActorSubjects([candidateById.get(command.identity.identityCandidateId),
        ...asset.candidateIds.map((id) => candidateById.get(id))])) {
      fail('IDENTITY_REVIEW_COMMAND_INVALID', '实体或视觉归属无效');
    }
    assertReviewSeriesIdentity(command.identity, asset.category, choices);
    if (asset.identity && (asset.identity.identityCandidateId !== command.identity.identityCandidateId
      || asset.identity.entityId !== command.identity.entityId)) detachReviewEntity(assets, asset);
    asset.identity = structuredClone(command.identity);
    asset.importanceStale = true;
    if (command.identity.decision === 'reuse') {
      const visual = choices.visuals.find((item) => item.visualId === command.identity.visualId && item.version === command.identity.visualVersion);
      asset.assetName = visual.name;
      asset.scriptSetting = visual.scriptSetting ?? '';
    }
    touchedCandidateIds = [...asset.candidateIds];
    resolvedConflictTypes = command.identity.decision === 'pending' ? [] : ['identity', 'visual_form'];
  } else if (exactKeys(command, ['type', 'draftAssetId', 'visualId', 'visualVersion']) && command.type === 'set_reference') {
    const asset = requireAsset(assets, command.draftAssetId);
    if (asset.identity?.decision !== 'new' || !asset.identity.entityId) {
      fail('IDENTITY_REVIEW_COMMAND_INVALID', '仅已确认历史实体的本季新造型可选择参考');
    }
    const identity = structuredClone(asset.identity);
    delete identity.referenceVisualId;
    delete identity.referenceVisualVersion;
    if (command.visualId !== '' || command.visualVersion !== 0) {
      identity.referenceVisualId = command.visualId;
      identity.referenceVisualVersion = command.visualVersion;
    }
    if (!validAssetIdentity(identity)) fail('IDENTITY_REVIEW_COMMAND_INVALID', '参考造型关系字段无效');
    assertReviewSeriesIdentity(identity, asset.category, choices);
    asset.identity = identity;
    touchedCandidateIds = [];
    resolvedConflictTypes = [];
  } else if (exactKeys(command, ['assetName', 'draftAssetId', 'type']) && command.type === 'rename') {
    const asset = requireAsset(assets, command.draftAssetId);
    assertReuseWritable(asset);
    if (typeof command.assetName !== 'string' || !command.assetName.trim()) {
      fail('IDENTITY_REVIEW_COMMAND_INVALID', '视觉资产名称不能为空');
    }
    asset.assetName = command.assetName.trim();
    touchedCandidateIds = [...asset.candidateIds];
    resolvedConflictTypes = ['name'];
  } else if (exactKeys(command, ['category', 'draftAssetId', 'type'])
    && command.type === 'change_category') {
    const asset = requireAsset(assets, command.draftAssetId);
    // Confirming the existing category never changes a reused definition.
    if (asset.category !== command.category) assertReuseWritable(asset);
    if (!EPISODE_CANDIDATE_CATEGORIES.includes(command.category)) {
      fail('IDENTITY_REVIEW_COMMAND_INVALID', '视觉资产类别无效');
    }
    if (asset.category !== command.category && asset.identity) {
      const pending = asset.identity.decision === 'pending' || Boolean(asset.identity.entityId);
      detachReviewEntity(assets, asset);
      if (pending) asset.identity.decision = 'pending';
    }
    asset.category = command.category;
    asset.importanceStale = true;
    touchedCandidateIds = [...asset.candidateIds];
    resolvedConflictTypes = ['category'];
  } else if (exactKeys(command, ['assetName', 'draftAssetIds', 'type'])
    && command.type === 'merge') {
    if (!Array.isArray(command.draftAssetIds) || command.draftAssetIds.length < 2
      || new Set(command.draftAssetIds).size !== command.draftAssetIds.length
      || typeof command.assetName !== 'string' || !command.assetName.trim()) {
      fail('IDENTITY_REVIEW_COMMAND_INVALID', '合并命令字段无效');
    }
    const selected = command.draftAssetIds.map((draftAssetId) => requireAsset(assets, draftAssetId));
    selected.forEach(assertReuseWritable);
    touchedCandidateIds = selected.flatMap(({ candidateIds }) => candidateIds);
    resolvedConflictTypes = ALL_REVIEW_CONFLICT_TYPES;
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
      ...(selected[0].identity ? { identity: structuredClone(selected[0].identity) } : {}),
      importanceStale: true,
      scriptSetting: combinedScriptSetting(
        touchedCandidateIds.map((candidateId) => candidateById.get(candidateId))
      ),
      candidateIds: [...new Set(selected.flatMap(({ candidateIds }) => candidateIds))],
      ...(selected.some(asset => asset.stateVisualSources) ? { stateVisualSources: selected.flatMap(asset => asset.stateVisualSources ?? []) } : {}),
      occurrenceSelection: selected.flatMap(asset => assetOccurrenceSelection(asset, candidateById))
    });
  } else if (exactKeys(command, ['assets', 'draftAssetId', 'type']) && command.type === 'split') {
    const source = requireAsset(assets, command.draftAssetId);
    assertReuseWritable(source);
    touchedCandidateIds = [...source.candidateIds];
    resolvedConflictTypes = ALL_REVIEW_CONFLICT_TYPES;
    if (!Array.isArray(command.assets) || command.assets.length < 2) {
      fail('IDENTITY_REVIEW_COMMAND_INVALID', '拆分/新建命令至少需要两个有来源结果');
    }
    const proposedIds = [];
    const replacements = command.assets.map((asset, offset) => {
      if (!exactKeys(asset, ['assetName', 'candidateIds', 'category'])
        || typeof asset.assetName !== 'string' || !asset.assetName.trim()
        || !EPISODE_CANDIDATE_CATEGORIES.includes(asset.category)
        || !Array.isArray(asset.candidateIds) || asset.candidateIds.length === 0) {
        fail('IDENTITY_REVIEW_COMMAND_INVALID', '拆分/新建结果字段无效或没有来源候选');
      }
      proposedIds.push(...asset.candidateIds);
      return {
        draftAssetId: generatedDraftAssetId(operationId, offset, asset.candidateIds),
        category: asset.category,
        assetName: asset.assetName.trim(),
        ...(source.identity ? { identity: { ...source.identity,
          decision: source.identity.decision === 'pending' ? 'pending' : 'new', visualId: '', visualVersion: 0 } } : {}),
        importanceStale: true,
        scriptSetting: combinedScriptSetting(
          asset.candidateIds.map((candidateId) => candidateById.get(candidateId))
        ),
        candidateIds: [...asset.candidateIds],
        ...(source.stateVisualSources ? { stateVisualSources: source.stateVisualSources.filter(item => asset.candidateIds.includes(item.candidateId)) } : {}),
        occurrenceSelection: assetOccurrenceSelection(source, candidateById).filter(key => asset.candidateIds.some(id => key.startsWith(id + ':')))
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
    detachReviewEntity(assets, asset);
    touchedCandidateIds = [...asset.candidateIds];
    resolvedConflictTypes = ALL_REVIEW_CONFLICT_TYPES;
    assets.splice(assets.indexOf(asset), 1);
    if (asset.occurrenceSelection) deletedOccurrenceKeys.push(...assetOccurrenceSelection(asset, candidateById));
    else deletedCandidateIds.push(...asset.candidateIds);
    deletedCandidateIds.sort();
  } else if (exactKeys(command, ['draftAssetId', 'type']) && command.type === 'confirm') {
    const asset = requireAsset(assets, command.draftAssetId);
    touchedCandidateIds = [...asset.candidateIds];
    resolvedConflictTypes = ALL_REVIEW_CONFLICT_TYPES;
  } else {
    fail('IDENTITY_REVIEW_COMMAND_INVALID', '审核公共命令结构或类型无效');
  }
  return { assets, deletedCandidateIds, deletedOccurrenceKeys, touchedCandidateIds, resolvedConflictTypes };
};

export const startIdentityReview = async ({ projectRoot, document, maybeFault }) => {
  return withIdentityReviewOwner(projectRoot, 'start-review', async () => {
    const { directorySource, candidateById, candidateResults, store } = await loadReviewAuthority({
      projectRoot, document, maybeFault
    });
    const current = await store.readCurrent();
    if (current !== null) {
      if (!sameJson(current.sourceDirectory, sourceReference(directorySource))) {
        await assertReviewIsMutable(projectRoot, document);
        const priorDirectory = candidateResults.find(item => item.directory.revision === current.sourceDirectory.directoryHash)?.directory;
        if (!priorDirectory || current.sourceDirectory.sourceFingerprint !== document.sourceFingerprint) {
          fail('IDENTITY_REVIEW_SOURCE_INVALID', '审核草稿来源目录不属于当前剧本提交链');
        }
        const changed = rebaseDirectoryReview({ current,
          baseline: initialAssets(projectDirectoryReviewSource(priorDirectory), candidateById),
          incoming: initialAssets(directorySource, candidateById), directoryHash: directorySource.directoryHash });
        assertCompleteOwnership(changed, candidateById);
        const reference = { revisionId: current.revisionId, draftHash: current.draftHash };
        const rebased = await store.publish({ ...changed, sourceDirectory: sourceReference(directorySource),
          expectedCurrentRef: reference, operationId: `rebase-${directorySource.directoryHash}-${current.revisionId}`,
          operationHash: jsonSha256({ reference, directoryHash: directorySource.directoryHash }),
          resolvedConflictIds: current.resolvedConflictIds });
        return publicReview(rebased, directorySource, candidateById);
      }
      return publicReview(current, directorySource, candidateById);
    }
    const assets = initialAssets(directorySource, candidateById);
    const operationId = `initialize-review-${directorySource.directoryHash}`;
    const operationHash = jsonSha256({ type: 'initialize', sourceDirectory: sourceReference(directorySource), assets });
    const revision = await store.publish({
      sourceDirectory: sourceReference(directorySource),
      expectedCurrentRef: null,
      operationId,
      operationHash,
      assets,
      deletedCandidateIds: [],
      resolvedConflictIds: []
    });
    return publicReview(revision, directorySource, candidateById);
  });
};

export const applyIdentityReviewCommand = async ({
  projectRoot, document, sourceRevision, operationId, command, maybeFault
}) => {
  if (typeof operationId !== 'string' || !operationId.trim()) {
    fail('INVALID_OPERATION_ID', '审核 operationId 格式无效');
  }
  return withIdentityReviewOwner(projectRoot, operationId, async () => {
    await assertReviewIsMutable(projectRoot, document);
    const authority = await loadReviewAuthority({ projectRoot, document, maybeFault });
    const source = await authority.store.readRevision(sourceRevision);
    const needsRebase = !sameJson(source.sourceDirectory, sourceReference(authority.directorySource));
    const sourceIndex = authority.candidateResults.findIndex(item => item.directory.revision === source.sourceDirectory.directoryHash);
    if (sourceIndex < 0 || source.sourceDirectory.sourceFingerprint !== document.sourceFingerprint) {
      fail('IDENTITY_REVIEW_SOURCE_INVALID', '审核命令来源目录不属于当前剧本提交链');
    }
    const commandDirectory = projectDirectoryReviewSource(authority.candidateResults[sourceIndex].directory);
    const { candidateById: commandCandidates } = validatedDirectoryInputs(commandDirectory, authority.candidateResults.slice(0, sourceIndex + 1));
    assertCompleteOwnership(source, commandCandidates);
    const choices = await readReviewSeriesSource(projectRoot, document);
    const allCases = [...unresolvedCases(commandDirectory, commandCandidates), ...source.localConflicts];
    const explicitCase = command?.type === 'resolve_case' && exactKeys(command, ['type', 'caseId', 'reason'])
      && typeof command.reason === 'string' && command.reason.trim() ? allCases.find(item => item.caseId === command.caseId) : null;
    if (command?.type === 'resolve_case' && !explicitCase) fail('IDENTITY_REVIEW_COMMAND_INVALID', '须选择当前具体疑点并填写核对依据');
    const changed = explicitCase ? { assets: structuredClone(source.assets), deletedCandidateIds: source.deletedCandidateIds,
      deletedOccurrenceKeys: source.deletedOccurrenceKeys,
      touchedCandidateIds: [], resolvedConflictTypes: [] } : applyCommand(source, command, operationId, commandCandidates, choices);
    if (changed.resolvedConflictTypes.some((type) => ['identity', 'visual_form'].includes(type))) {
      for (const asset of changed.assets) {
        if ([...asset.candidateIds, ...(asset.comparisonCandidateIds ?? [])]
          .some((id) => changed.touchedCandidateIds.includes(id))) delete asset.comparisonCandidateIds;
      }
    }
    assertCompleteOwnership(changed, commandCandidates);
    const resolvedConflictIds = new Set(source.resolvedConflictIds);
    if (explicitCase) for (const type of explicitCase.conflictTypes) resolvedConflictIds.add(conflictId(explicitCase.caseId, type));
    for (const reviewCase of allCases) {
      if (!reviewCase.candidateIds.some((candidateId) => changed.touchedCandidateIds.includes(candidateId))) {
        continue;
      }
      for (const conflictType of reviewCase.conflictTypes) {
        if (changed.resolvedConflictTypes.includes(conflictType)) {
          resolvedConflictIds.add(conflictId(reviewCase.caseId, conflictType));
        }
      }
    }
    const localConflicts = explicitCase ? [...source.localConflicts.filter(item => item.caseId !== explicitCase.caseId),
      { ...explicitCase, resolution: { operationId, reason: command.reason.trim() } }] : source.localConflicts;
    const updated = { ...source, ...changed, localConflicts };
    const saved = needsRebase ? rebaseDirectoryReview({ current: updated,
      baseline: initialAssets(commandDirectory, authority.candidateById),
      incoming: initialAssets(authority.directorySource, authority.candidateById),
      directoryHash: authority.directorySource.directoryHash }) : updated;
    assertCompleteOwnership(saved, authority.candidateById);
    const operationHash = jsonSha256({ type: 'command', sourceRevision, command });
    const revision = await authority.store.publish({
      sourceDirectory: sourceReference(authority.directorySource),
      expectedCurrentRef: sourceRevision,
      operationId,
      operationHash,
      assets: saved.assets,
      deletedCandidateIds: saved.deletedCandidateIds,
      deletedOccurrenceKeys: saved.deletedOccurrenceKeys,
      localConflicts: saved.localConflicts,
      resolvedConflictIds: [...resolvedConflictIds].sort()
    });
    return Object.freeze({ ...publicReview(revision, authority.directorySource, authority.candidateById),
      workbenchMutation: reviewMutation(source, revision, operationId) });
  });
};

export const undoIdentityReview = async ({
  projectRoot, document, sourceRevision, operationId, maybeFault
}) => {
  if (typeof operationId !== 'string' || !operationId.trim()) {
    fail('INVALID_OPERATION_ID', '审核 operationId 格式无效');
  }
  return withIdentityReviewOwner(projectRoot, operationId, async () => {
    await assertReviewIsMutable(projectRoot, document);
    const authority = await loadReviewAuthority({ projectRoot, document, maybeFault });
    const source = await authority.store.readRevision(sourceRevision);
    const undoReference = Object.hasOwn(source, 'undoReference') ? source.undoReference : source.parentReference;
    if (undoReference === null) {
      fail('IDENTITY_REVIEW_UNDO_UNAVAILABLE', '首个审核 draft revision 不能撤销');
    }
    let parent = await authority.store.readRevision(undoReference);
    if (!sameJson(parent.sourceDirectory, sourceReference(authority.directorySource))) {
      const prior = authority.candidateResults.find(item => item.directory.revision === parent.sourceDirectory.directoryHash)?.directory;
      if (!prior) fail('IDENTITY_REVIEW_SOURCE_INVALID', '撤销来源目录已失效');
      parent = { ...parent, ...rebaseDirectoryReview({ current: parent,
        baseline: initialAssets(projectDirectoryReviewSource(prior), authority.candidateById),
        incoming: initialAssets(authority.directorySource, authority.candidateById), directoryHash: authority.directorySource.directoryHash }) };
    }
    assertCompleteOwnership(parent, authority.candidateById);
    const operationHash = jsonSha256({ type: 'undo', sourceRevision });
    const revision = await authority.store.publish({
      sourceDirectory: sourceReference(authority.directorySource),
      expectedCurrentRef: sourceRevision,
      operationId,
      operationHash,
      undoReference: Object.hasOwn(parent, 'undoReference') ? parent.undoReference : parent.parentReference,
      assets: parent.assets,
      deletedCandidateIds: parent.deletedCandidateIds,
      deletedOccurrenceKeys: parent.deletedOccurrenceKeys,
      resolvedConflictIds: parent.resolvedConflictIds
      , localConflicts: parent.localConflicts
    });
    return Object.freeze({ ...publicReview(revision, authority.directorySource, authority.candidateById),
      workbenchMutation: reviewMutation(source, revision, operationId) });
  });
};

const publicApprovedAssetQueue = (revision) => Object.freeze({
  reference: Object.freeze({ sealId: revision.sealId, sealHash: revision.sealHash }),
  sourceRevision: structuredClone(revision.sourceDraft),
  assets: structuredClone(revision.assets),
  occurrenceFacts: structuredClone(revision.occurrenceFacts)
});

export const sealIdentityReviewUnderOwner = async ({
  project, projectRoot, document, sourceRevision, operationId, reviewMaybeFault, sealMaybeFault
}) => {
  const authority = await loadReviewAuthority({
    projectRoot, document, maybeFault: reviewMaybeFault
  });
  if (authority.directorySource.committedEpisodes !== document.episodes.length) fail('IDENTITY_REVIEW_DIRECTORY_INCOMPLETE', '全部剧集提交后才能锁定');
  const importance = await readDirectoryImportance(projectRoot);
  if (!importance?.selection || importance.directoryRevision !== authority.directorySource.directoryHash || importance.pendingLinks?.length) {
    fail('DIRECTORY_IMPORTANCE_NOT_READY', '主角识别与当前目录重要性尚未就绪');
  }
  const source = await authority.store.readRevision(sourceRevision);
  const current = await authority.store.readCurrent();
  if (!sameJson(
    { revisionId: current?.revisionId, draftHash: current?.draftHash },
    sourceRevision
  )) {
    fail('IDENTITY_REVIEW_STALE_REVISION', 'seal source revision 已陈旧');
  }
  if (!sameJson(source.sourceDirectory, sourceReference(authority.directorySource))) {
    fail('IDENTITY_REVIEW_SOURCE_INVALID', 'seal 来源 draft 不属于当前最终 directorySource');
  }
  assertCompleteOwnership(source, authority.candidateById);
  const sealStore = new IdentitySealStore(projectRoot, {
    maybeFault: sealMaybeFault
  });
  let existingSeal = null;
  try {
    existingSeal = await sealStore.readCurrent();
  } catch (error) {
    if (error?.code !== 'IDENTITY_SEAL_RECOVERY_REQUIRED') throw error;
  }
  if (existingSeal !== null) {
    if (!sameJson(existingSeal.sourceDraft, sourceRevision)
      || !sameJson(existingSeal.sourceDirectory, sourceReference(authority.directorySource))) {
      fail('IDENTITY_SEAL_ALREADY_COMMITTED', '审核通过队列已经由其他审核 revision 封存');
    }
    return publicApprovedAssetQueue(existingSeal);
  }
  await reviewMaybeFault?.('after_seal_source_validated');
  const remainingCases = [...unresolvedCases(authority.directorySource, authority.candidateById), ...source.localConflicts].flatMap((reviewCase) => (
    reviewCase.conflictTypes.filter((conflictType) => (
      !source.resolvedConflictIds.includes(conflictId(reviewCase.caseId, conflictType))
    )).map((conflictType) => ({ caseId: reviewCase.caseId, conflictType }))
  ));
  if (remainingCases.length > 0 || pendingBindings(source, authority.directorySource, authority.candidateById).length > 0) {
    fail('IDENTITY_REVIEW_UNRESOLVED', '仍有未解决的身份、视觉形态、制作资格、类别或名称冲突');
  }
  assertDistinctReviewNames(source.assets);
  const numbering = project ? await readSeriesNumberingContext(project) : {};
  const sourcePlan = source.assets.map((asset, offset) => {
    const candidates = selectReviewCandidates(asset, authority.candidateById);
    const episodeIndexes = candidates.map(({ episodeIndex }) => episodeIndex);
    const firstEpisodeIndex = Math.min(...episodeIndexes);
    return {
      draftAssetId: asset.draftAssetId,
      category: asset.category,
      assetName: asset.assetName,
      candidateIds: [...asset.candidateIds],
      scriptSetting: asset.scriptSetting,
      appearanceCount: new Set(episodeIndexes).size,
      occurrenceFacts: occurrenceFactsForCandidates(candidates),
      firstEpisodeIndex,
      sourceSeasonNumber: sourceSeasonForIdentity(asset.identity, numbering),
      sourceOrder: offset + 1
    };
  });
  const legacyPlan = sourcePlan.map(({ sourceSeasonNumber: _origin, ...asset }) => asset);
  const plan = [...sourcePlan].sort((left, right) => left.firstEpisodeIndex - right.firstEpisodeIndex
    || left.sourceOrder - right.sourceOrder)
    .map((asset, offset) => ({ ...asset, sourceOrder: offset + 1 }));
  if (plan.some(({ appearanceCount, candidateIds }) => appearanceCount < 1 || candidateIds.length < 1)) {
    fail('IDENTITY_REVIEW_SOURCE_INVALID', '封存后的每个视觉资产必须关联至少一个已验证来源候选');
  }
  const planHash = jsonSha256({
    sourceRevision,
    sourceDirectory: sourceReference(authority.directorySource),
    plan
  });
  const revision = await sealStore.seal({
    sourceDraft: sourceRevision,
    sourceDirectory: sourceReference(authority.directorySource),
    operationId,
    planHash,
    legacyPlan: {
      planHash: jsonSha256({ sourceRevision, sourceDirectory: sourceReference(authority.directorySource), plan: legacyPlan }),
      allocatePublication: () => allocateFormalAssetPublication(legacyPlan)
    },
    allocatePublication: () => allocateFormalAssetPublication(plan)
  });
  return publicApprovedAssetQueue(revision);
};

export const sealIdentityReview = async (request) => {
  if (typeof request.operationId !== 'string' || !request.operationId.trim()) {
    fail('INVALID_OPERATION_ID', 'seal operationId 格式无效');
  }
  return withIdentityReviewOwner(
    request.projectRoot,
    request.operationId,
    () => sealIdentityReviewUnderOwner(request)
  );
};
