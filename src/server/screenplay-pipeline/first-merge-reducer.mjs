import {
  EPISODE_CANDIDATE_CATEGORIES,
  EPISODE_CANDIDATE_CATEGORY_TOKENS,
  jsonSha256
} from './episode-candidate-schema.mjs';
import { fail } from './contracts.mjs';
import { canAssignCandidateCategory, compatibleActorSubjects } from './actor-classification.mjs';
import { validDefaultAssessment } from './default-form.mjs';
import {
  exactKeys,
  MERGE_REVIEW_REASONS,
  mergeBindingFingerprint
} from './first-merge-contracts.mjs';

const OPERATION_KEYS = Object.freeze([
  'candidateIds', 'category', 'inputFingerprint', 'referenceCandidateId',
  'reviewReasons', 'rulesFingerprint', 'type'
]);
export const reduceMergeOperations = ({ response, invocation, candidates }) => {
  if (mergeBindingFingerprint(invocation) !== invocation.inputFingerprint) {
    fail('MERGE_INVOCATION_TAMPERED', 'merge invocation 与输入指纹不一致');
  }
  if (!exactKeys(response, ['operations']) || !Array.isArray(response.operations)) {
    fail('MERGE_OPERATIONS_INVALID', 'merge Agent 只能返回 operations');
  }
  const candidateById = new Map();
  const candidateOrder = new Map();
  for (const [index, candidate] of candidates.entries()) {
    if (candidateById.has(candidate.candidateId)) {
      fail('MERGE_CANDIDATE_SET_INVALID', '归并输入含重复候选身份');
    }
    candidateById.set(candidate.candidateId, candidate);
    candidateOrder.set(candidate.candidateId, index);
  }
  const consumed = new Set();
  const modern = invocation.rules.version === 'screenplay-parallel-entity-visual-v2';
  const normalized = [];
  for (const operation of response.operations) {
    const hasRationale = modern && Object.hasOwn(operation, 'reviewRationale');
    const hasDefault = modern && Object.hasOwn(operation, 'defaultAssessment');
    if (!exactKeys(operation, [...OPERATION_KEYS, ...(hasDefault ? ['defaultAssessment'] : []), ...(hasRationale ? ['reviewRationale'] : []), ...(modern ? [
      'identityCandidateId', 'entityId', 'visualId', 'visualVersion', 'decision'
    ] : [])])
      || operation.type !== 'group'
      || !EPISODE_CANDIDATE_CATEGORIES.includes(operation.category)
      || operation.inputFingerprint !== invocation.inputFingerprint
      || operation.rulesFingerprint !== invocation.rules.fingerprint
      || !Array.isArray(operation.candidateIds)
      || operation.candidateIds.length === 0
      || !Array.isArray(operation.reviewReasons)
      || operation.reviewReasons.some((reason) => !MERGE_REVIEW_REASONS.includes(reason))
      || new Set(operation.reviewReasons).size !== operation.reviewReasons.length
      || typeof operation.referenceCandidateId !== 'string'
      || hasRationale && (typeof operation.reviewRationale !== 'string' || !operation.reviewRationale.trim())
      || hasDefault && (!validDefaultAssessment(operation.defaultAssessment) || operation.defaultAssessment.source !== 'agent')) {
      fail('MERGE_OPERATIONS_INVALID', 'merge operation 结构或输入/规则指纹无效');
    }
    const local = new Set();
    if (modern && (!candidateById.has(operation.identityCandidateId)
      || !canAssignCandidateCategory(candidateById.get(operation.identityCandidateId), operation.category)
      || !['reuse', 'new', 'pending'].includes(operation.decision)
      || typeof operation.entityId !== 'string' || typeof operation.visualId !== 'string'
      || !Number.isSafeInteger(operation.visualVersion))) fail('MERGE_OPERATIONS_INVALID', '实体与视觉归属无效');
    for (const candidateId of operation.candidateIds) {
      const candidate = candidateById.get(candidateId);
      if (!candidate) fail('MERGE_UNKNOWN_CANDIDATE_REFERENCE', 'merge operation 引用了未知候选');
      if (candidate.category !== operation.category && !(modern && canAssignCandidateCategory(candidate, operation.category))) {
        fail('MERGE_CATEGORY_CROSSOVER', 'merge operation 不得跨候选类别');
      }
      if (local.has(candidateId) || consumed.has(candidateId)) {
        fail('MERGE_CANDIDATE_DUPLICATED', '每个候选必须且只能被消费一次');
      }
      local.add(candidateId);
      consumed.add(candidateId);
    }
    const reference = candidateById.get(operation.referenceCandidateId);
    if (!reference) fail('MERGE_UNKNOWN_CANDIDATE_REFERENCE', 'merge operation 引用了未知代表候选');
    if ((reference.category !== operation.category && !(modern && canAssignCandidateCategory(reference, operation.category)))
      || !local.has(operation.referenceCandidateId)) {
      fail('MERGE_CATEGORY_CROSSOVER', '代表候选必须已知、已消费且属于同一类别');
    }
    if (modern && !compatibleActorSubjects([candidateById.get(operation.identityCandidateId),
      ...operation.candidateIds.map((id) => candidateById.get(id))])) {
      fail('MERGE_CATEGORY_CROSSOVER', '群体与具体成员不能归并为同一实体');
    }
    normalized.push({
      type: 'group',
      category: operation.category,
      candidateIds: [...local].sort((left, right) => candidateOrder.get(left) - candidateOrder.get(right)),
      referenceCandidateId: operation.referenceCandidateId,
      reviewReasons: [...operation.reviewReasons].sort((left, right) => (
        MERGE_REVIEW_REASONS.indexOf(left) - MERGE_REVIEW_REASONS.indexOf(right)
      )),
      inputFingerprint: operation.inputFingerprint,
      rulesFingerprint: operation.rulesFingerprint,
      ...(hasRationale ? { reviewRationale: operation.reviewRationale } : {}),
      ...(hasDefault ? { defaultAssessment: structuredClone(operation.defaultAssessment) } : {}),
      ...(modern ? { identity: {
        identityCandidateId: operation.identityCandidateId, entityId: operation.entityId,
        visualId: operation.visualId, visualVersion: operation.visualVersion, decision: operation.decision
      } } : {})
    });
  }
  if (consumed.size !== candidateById.size) {
    fail('MERGE_CANDIDATE_MISSING', 'merge operations 必须守恒消费全部候选');
  }
  normalized.sort((left, right) => {
    const categoryOffset = EPISODE_CANDIDATE_CATEGORIES.indexOf(left.category)
      - EPISODE_CANDIDATE_CATEGORIES.indexOf(right.category);
    if (categoryOffset !== 0) return categoryOffset;
    return candidateOrder.get(left.candidateIds[0]) - candidateOrder.get(right.candidateIds[0]);
  });
  const categoryOrdinals = new Map();
  const groups = normalized.map((operation) => {
    const ordinal = (categoryOrdinals.get(operation.category) ?? 0) + 1;
    categoryOrdinals.set(operation.category, ordinal);
    return Object.freeze({
      groupId: `${invocation.blockId}-${EPISODE_CANDIDATE_CATEGORY_TOKENS[operation.category]}-${String(ordinal).padStart(4, '0')}`,
      category: operation.category,
      candidateIds: [...operation.candidateIds],
      referenceCandidateId: operation.referenceCandidateId,
      reviewReasons: [...operation.reviewReasons],
      ...(operation.reviewRationale ? { reviewRationale: operation.reviewRationale } : {}),
      ...(operation.defaultAssessment ? { defaultAssessment: operation.defaultAssessment } : {}),
      ...(modern ? { identity: operation.identity } : {})
    });
  });
  return Object.freeze({
    groups,
    operationHash: jsonSha256({ operations: normalized })
  });
};

// Ticket 08 compatibility: the reducer now validates every fixed block.
export const reduceFirstMergeOperations = reduceMergeOperations;
