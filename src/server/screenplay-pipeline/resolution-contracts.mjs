import Ajv2020 from 'ajv/dist/2020.js';
import { parallelMatchSchema, validateMatch } from './matching-validation.mjs';

const object = properties => ({ type: 'object', additionalProperties: false, properties, required: Object.keys(properties) });
const array = items => ({ type: 'array', items });
const string = { type: 'string' };
const scene = object({ episodeIndex: { type: 'integer', minimum: 1 }, sceneIndex: { type: 'integer', minimum: 1 },
  candidateIds: { type: 'array', minItems: 1, items: string } });
const association = object({ leftCandidateId: string, rightCandidateId: string, clueIds: array(string), reason: string });

export function resolutionResultSchema(invocation, members, { finalReview = false } = {}) {
  const operation = parallelMatchSchema(invocation, members).properties.operations.items;
  for (const field of ['inputFingerprint', 'rulesFingerprint']) {
    delete operation.properties[field]; operation.required = operation.required.filter(key => key !== field);
  }
  return object({ taskId: string, status: { type: 'string', enum: finalReview ? ['decided', 'source_insufficient'] : ['decided', 'needs_context', 'source_insufficient'] },
    reason: string, operations: array(operation), associations: array(association), requestedContexts: array(scene),
    coverage: array(object({ candidateId: string, handledClueIds: array(string) })),
    handledEventIds: array(string), ...(finalReview ? { reviewCandidateIds: array(string) } : {}) });
}

export const resolutionOutputSchema = (invocation, members, options) => object({ results: array(resolutionResultSchema(invocation, members, options)) });
const invalid = message => { throw Object.assign(new Error(message), { code: 'MATCHING_TASK_OUTPUT_INVALID' }); };

// In the final answer, a known comparison outside this case is a review note,
// not a new automatic dependency and not an invalid entire answer.
export const finalExternalComparisons = (result, validation) => validation.finalReview && validation.kind === 'resolution'
  ? result.associations.filter(edge => [edge.leftCandidateId, edge.rightCandidateId].some(id =>
    validation.currentDirectoryIds.includes(id) && !validation.members.some(member => member.candidateId === id))) : [];

// These same checks consume live answers and exact receipts after restart.
export function validateResolutionResult(result, validation) {
  const { invocation, members, input, kind, taskId, directoryIds, clueIds, focus } = validation;
  result = structuredClone(result);
  for (const op of result.operations ?? []) { delete op.inputFingerprint; delete op.rulesFingerprint; }
  if (!new Ajv2020({ strict: true }).compile(resolutionResultSchema(invocation, members, validation))(result)) invalid('消解问题答卷结构无效');
  if (result.taskId !== taskId) invalid('消解问题标识不匹配');
  if (result.status !== 'decided' && !result.reason.trim()) invalid('补证或来源不足必须说明缺失依据');
  if (result.status === 'needs_context' && !result.requestedContexts.length && !result.associations.length) invalid('补证必须指定所需场次或比较对象');
  if (result.status !== 'needs_context' && result.requestedContexts.length) invalid('未处理的补证请求不能冒充已完成');
  if (validation.finalReview) {
    const allowed = kind === 'coverage' ? validation.currentDirectoryIds : members.map(member => member.candidateId);
    if (new Set(result.reviewCandidateIds).size !== result.reviewCandidateIds.length
      || result.reviewCandidateIds.some(id => !allowed.includes(id))
      || (result.status === 'decided') !== (result.reviewCandidateIds.length === 0)) invalid('最后核对必须精确列出尚有歧义的候选');
  }
  if (result.requestedContexts.some(scene => !validation.sceneIds?.includes(`${scene.episodeIndex}:${scene.sceneIndex}`))) invalid('补证场次不存在');
  const contextIds = kind === 'coverage' && validation.eventIds?.length
    ? validation.currentDirectoryIds ?? directoryIds : members.map(member => member.candidateId);
  if (result.requestedContexts.some(scene => scene.candidateIds.some(id => !contextIds.includes(id)))) invalid('补证必须指定当前问题中的受影响候选');
  for (const edge of result.associations) {
    if (validation.currentDirectoryIds && ![edge.leftCandidateId, edge.rightCandidateId].some(id => validation.currentDirectoryIds.includes(id))) {
      invalid('关联必须涉及本季候选，不能修改历史身份关系');
    }
    if (edge.leftCandidateId === edge.rightCandidateId || !directoryIds.includes(edge.leftCandidateId)
      || !directoryIds.includes(edge.rightCandidateId) || !edge.reason.trim()
      || edge.clueIds.some(id => !clueIds.includes(id))) invalid('关联必须引用已提供线索及两个已知候选');
    if (!validation.eventIds?.length && !members.some(member => [edge.leftCandidateId, edge.rightCandidateId].includes(member.candidateId))) invalid('关联未涉及当前问题');
  }
  if (kind === 'coverage') {
    const expected = validation.eventIds ?? [];
    if (result.handledEventIds.length !== expected.length || new Set(result.handledEventIds).size !== expected.length
      || expected.some(id => !result.handledEventIds.includes(id))) invalid('关联覆盖遗漏或重复剧情事件');
    if (result.operations.length) invalid('关联覆盖不能给出身份或视觉裁决');
    if (result.coverage.length !== focus.length) invalid('关联覆盖遗漏候选');
    for (const item of focus) {
      const entries = result.coverage.filter(entry => entry.candidateId === item.candidateId);
      if (entries.length !== 1 || entries[0].handledClueIds.length !== item.clueIds.length
        || new Set(entries[0].handledClueIds).size !== item.clueIds.length
        || item.clueIds.some(id => !entries[0].handledClueIds.includes(id))) invalid('关联覆盖遗漏或重复身份指向');
    }
  } else {
    if (result.handledEventIds.length) invalid('身份裁决不能伪造剧情事件覆盖账');
    if (result.coverage.length) invalid('身份裁决不能伪造新的覆盖账');
    const response = { operations: result.operations.map(op => ({ ...op, inputFingerprint: invocation.inputFingerprint,
      rulesFingerprint: invocation.rules.fingerprint })) };
    const checked = validateMatch(response, parallelMatchSchema(invocation, members), members, input);
    const owners = new Map(checked.operations.flatMap(op => op.candidateIds.map(id => [id, op])));
    for (const op of checked.operations) {
      const anchor = owners.get(op.identityCandidateId);
      if (!anchor || anchor.identityCandidateId !== op.identityCandidateId || anchor.category !== op.category
        || anchor.entityId !== op.entityId) invalid('同一实体的各视觉归属或最终类别不一致');
    }
    if (result.status === 'decided' && checked.operations.some(op => op.decision === 'pending')) invalid('待核对项必须说明补证需求或来源不足');
    if (validation.finalReview) {
      const pendingIds = checked.operations.filter(op => op.decision === 'pending').flatMap(op => op.candidateIds);
      if (pendingIds.length !== result.reviewCandidateIds.length || pendingIds.some(id => !result.reviewCandidateIds.includes(id))) invalid('人工候选范围与待核对裁决不一致');
    }
    if (validation.reviewHints && !result.reason.trim()) invalid('必须说明前序关联疑点如何解决或保留');
    result = { ...result, operations: checked.operations };
  }
  return result;
}
