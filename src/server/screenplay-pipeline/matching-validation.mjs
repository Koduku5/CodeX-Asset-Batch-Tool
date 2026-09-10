import Ajv2020 from 'ajv/dist/2020.js';
import { mergeAgentOutputSchema } from './first-merge-contracts.mjs';
import { fail } from './contracts.mjs';
import { canAssignCandidateCategory, compatibleActorSubjects } from './actor-classification.mjs';

const IDENTITY_PROPERTIES = {
  identityCandidateId: { type: 'string', minLength: 1 },
  entityId: { type: 'string' },
  visualId: { type: 'string' },
  visualVersion: { type: 'integer', minimum: 0 },
  decision: { type: 'string', enum: ['reuse', 'new', 'pending'] }
};
export const parallelMatchSchema = (invocation, members) => {
  const schema = structuredClone(mergeAgentOutputSchema({ invocation,
    episodeCandidateResults: [{ candidates: members }] }));
  const item = schema.properties.operations.items;
  Object.assign(item.properties, IDENTITY_PROPERTIES);
  item.properties.defaultAssessment = { type: 'object', additionalProperties: false,
    properties: { status: { type: 'string', enum: ['default', 'non_default', 'undetermined'] }, reason: { type: 'string', minLength: 1 },
      evidenceIds: { type: 'array', items: { type: 'string' } }, source: { type: 'string', enum: ['agent', 'manual'] } },
    required: ['status', 'reason', 'evidenceIds', 'source'] };
  item.required.push(...Object.keys(IDENTITY_PROPERTIES));
  return schema;
};

export const validateMatch = (response, schema, members, input) => {
  const validate = new Ajv2020({ strict: true }).compile(schema);
  if (!validate(response)) fail('MERGE_OPERATIONS_INVALID', '实体／视觉判断输出结构无效');
  const consumed = new Set();
  const candidates = new Map(members.map((item) => [item.candidateId, item]));
  const categoryReview = new Set();
  const historicalAnchors = new Map(), reusedVisuals = new Set();
  for (const op of response.operations) {
    if (!candidates.has(op.identityCandidateId) || !op.candidateIds.includes(op.referenceCandidateId)) fail('MERGE_OPERATIONS_INVALID', '实体代表候选不属于本次比较');
    for (const id of op.candidateIds) {
      if (!candidates.has(id) || consumed.has(id)) fail('MERGE_CANDIDATE_DUPLICATED', '每个已知候选必须且只能分配一次');
      consumed.add(id);
    }
    if ([op.identityCandidateId, ...op.candidateIds].some((id) => !canAssignCandidateCategory(candidates.get(id), op.category))) {
      if (!op.reviewReasons.includes('category')) fail('MERGE_CATEGORY_CROSSOVER', '不允许自动跨候选类别归并，请保留原类别并标记 category 待核对');
      categoryReview.add(op.identityCandidateId);
    }
    if (!compatibleActorSubjects([candidates.get(op.identityCandidateId), ...op.candidateIds.map((id) => candidates.get(id))])) {
      fail('MERGE_OPERATIONS_INVALID', '群体与具体成员不能归并为同一实体');
    }
    if (op.entityId && !input.historicalEntities.some((entity) => entity.entityId === op.entityId && entity.category === op.category)) fail('SERIES_ENTITY_INVALID', '引用了未提供的历史实体');
    if (op.decision === 'reuse' && !input.historicalVisuals.some((visual) => (
      visual.visualId === op.visualId && visual.entityId === op.entityId && visual.version === op.visualVersion && !visual.retired
    ))) fail('SERIES_VISUAL_INVALID', '引用了错误的历史视觉或版本');
    if (op.entityId) {
      if (historicalAnchors.has(op.entityId) && historicalAnchors.get(op.entityId) !== op.identityCandidateId) {
        fail('SERIES_ENTITY_INVALID', '同一历史实体不能分配给不同的本季实体代表');
      }
      historicalAnchors.set(op.entityId, op.identityCandidateId);
    }
    if (op.decision === 'reuse') {
      const key = JSON.stringify([op.entityId, op.visualId, op.visualVersion]);
      if (reusedVisuals.has(key)) fail('SERIES_VISUAL_INVALID', '同一历史视觉必须收敛为一个视觉组并保留全部候选');
      reusedVisuals.add(key);
    }
    if (op.decision !== 'reuse' && (op.visualId !== '' || op.visualVersion !== 0)) fail('SERIES_VISUAL_INVALID', '非复用项不得绑定历史视觉');
    if (op.decision === 'pending') op.reviewReasons = [...new Set([...op.reviewReasons, 'identity', 'visual_form'])];
  }
  if (consumed.size !== members.length) fail('MERGE_CANDIDATE_MISSING', '判断结果缺少候选');
  // A model-declared category conflict is review input, never authority to move
  // candidates across categories. Keep every affected candidate and its evidence.
  if (categoryReview.size) return validateMatch({ operations: response.operations.flatMap((op) => (
    categoryReview.has(op.identityCandidateId) ? op.candidateIds.map((id) => ({ ...op,
      category: candidates.get(id).category, candidateIds: [id], referenceCandidateId: id, identityCandidateId: id,
      entityId: '', visualId: '', visualVersion: 0, decision: 'pending',
      reviewReasons: [...new Set([...op.reviewReasons, 'identity', 'visual_form', 'category'])]
    })) : [op]
  )) }, schema, members, input);
  return response;
};
