import Ajv2020 from 'ajv/dist/2020.js';
import { parallelMatchSchema, validateMatch } from './matching-validation.mjs';

const object = properties => ({ type: 'object', additionalProperties: false, properties, required: Object.keys(properties) });
const array = items => ({ type: 'array', items });
const string = { type: 'string' };
const scene = object({ episodeIndex: { type: 'integer', minimum: 1 }, sceneIndex: { type: 'integer', minimum: 1 },
  sourceKind: { type: 'string', enum: ['current', 'historical'] }, sourceFingerprint: string,
  candidateIds: { type: 'array', minItems: 1, items: string } });
const association = object({ leftCandidateId: string, rightCandidateId: string, clueIds: array(string), reason: string });
const disposition = object({ clueId: string, disposition: { type: 'string',
  enum: ['comparison', 'needs_context', 'source_insufficient', 'no_association'] }, reason: string, candidateIds: array(string) });
const repair = object({ episodeIndex: { type: 'integer', minimum: 1 }, candidateIds: array(string),
  reason: string, clueIds: array(string) });

export function resolutionResultSchema(invocation, members) {
  const operation = parallelMatchSchema(invocation, members).properties.operations.items;
  for (const field of ['inputFingerprint', 'rulesFingerprint']) {
    delete operation.properties[field]; operation.required = operation.required.filter(key => key !== field);
  }
  operation.properties.defaultAssessment = object({ status: { type: 'string', enum: ['default', 'non_default', 'undetermined'] },
    reason: { type: 'string', minLength: 1, maxLength: 2000, pattern: '\\S' }, evidenceIds: array(string), source: { type: 'string', const: 'agent' } });
  operation.required.push('defaultAssessment');
  return object({ taskId: string, status: { type: 'string', enum: ['decided', 'needs_context', 'source_insufficient'] },
    reason: string, operations: array(operation), associations: array(association), requestedContexts: array(scene),
    clueDispositions: array(disposition), candidateRepairRequests: array(repair),
    retrievalRequests: array(object({ candidateIds: array(string), searchPhrases: array(string), clueIds: array(string), reason: string })),
    resolvedClues: array(object({ clueId: string, reason: string, evidenceClueIds: array(string) })),
    coverage: array(object({ candidateId: string, handledClueIds: array(string) })),
    handledEventIds: array(string) });
}

export const resolutionOutputSchema = (invocation, members) => object({ results: array(resolutionResultSchema(invocation, members)) });
const invalid = message => { throw Object.assign(new Error(message), { code: 'MATCHING_TASK_OUTPUT_INVALID' }); };

// These same checks consume live answers and exact receipts after restart.
export function validateResolutionResult(result, validation) {
  const { invocation, members, input, kind, taskId, directoryIds, clueIds, focus } = validation;
  result = structuredClone(result);
  // Normalized receipts carry host bindings; revalidation derives them again
  // from the current host authority, never from model or persisted claims.
  for (const op of result.operations ?? []) { delete op.inputFingerprint; delete op.rulesFingerprint; }
  if (!new Ajv2020({ strict: true }).compile(resolutionResultSchema(invocation, members))(result)) invalid('消解问题答卷结构无效');
  if (result.taskId !== taskId) invalid('消解问题标识不匹配');
  if (result.status !== 'decided' && !result.reason.trim()) invalid('补证或来源不足必须说明缺失依据');
  if (result.status === 'needs_context' && !result.requestedContexts.length && !result.associations.length && !result.candidateRepairRequests.length && !result.retrievalRequests.length) invalid('补证必须指定所需场次、比较对象、检索或候选修订');
  if (result.status !== 'needs_context' && result.requestedContexts.length) invalid('未处理的补证请求不能冒充已完成');
  for (const context of result.requestedContexts) {
    if (context.sourceKind === 'current' && (context.sourceFingerprint !== validation.sourceFingerprint
      || !validation.sceneIds?.includes(`${context.episodeIndex}:${context.sceneIndex}`))) invalid('本季补证场次或来源不存在');
    if (context.sourceKind === 'historical' && !validation.historicalSourceFingerprints?.includes(context.sourceFingerprint)) invalid('历史补证必须来自本次问题冻结的历史来源');
  }
  const contextIds = kind === 'coverage' && validation.eventIds?.length
    ? validation.currentDirectoryIds ?? directoryIds : members.map(member => member.candidateId);
  if (result.requestedContexts.some(scene => scene.candidateIds.some(id => !contextIds.includes(id)))) invalid('补证必须指定当前问题中的受影响候选');
  for (const request of result.retrievalRequests) {
    if (result.status !== 'needs_context' || !request.candidateIds.length || !request.reason.trim()
      || request.candidateIds.some(id => !contextIds.includes(id)) || request.clueIds.some(id => !clueIds.includes(id))) invalid('检索扩查必须引用受影响候选与已提供线索');
  }
  for (const request of result.candidateRepairRequests) {
    if (result.status !== 'needs_context' || !request.reason.trim() || !request.candidateIds.length || !request.clueIds.length
      || request.clueIds.some(id => !clueIds.includes(id))
      || request.candidateIds.some(id => !contextIds.includes(id)
        || validation.candidateEpisodes?.[id] !== request.episodeIndex)) invalid('候选修订必须指定本集候选及已提供的原文问题');
  }
  for (const resolution of result.resolvedClues) {
    if (kind !== 'resolution' || !validation.unresolvedClueIds?.includes(resolution.clueId)
      || !resolution.reason.trim() || !resolution.evidenceClueIds.length
      || resolution.evidenceClueIds.some(id => !clueIds.includes(id))) invalid('解除未决指向必须引用该问题及有效原文');
  }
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
    const expectedClues = [...new Set([...focus.flatMap(item => item.clueIds), ...(validation.eventClueIds ?? [])])];
    if (result.clueDispositions.length !== expectedClues.length || new Set(result.clueDispositions.map(item => item.clueId)).size !== expectedClues.length
      || expectedClues.some(id => !result.clueDispositions.some(item => item.clueId === id))) invalid('关联覆盖必须逐线索保存处置');
    for (const item of result.clueDispositions) {
      if (!item.reason.trim()) invalid('线索处置必须说明理由');
      if (item.candidateIds.some(id => !validation.currentDirectoryIds.includes(id))
        || item.disposition === 'source_insufficient' && !item.candidateIds.length) invalid('来源不足必须明确受影响的本季候选');
      if (item.disposition === 'comparison' && !result.associations.some(edge => edge.clueIds.includes(item.clueId))) invalid('比较处置缺少对应比较边');
      if (item.disposition === 'needs_context' && result.status !== 'needs_context') invalid('必要线索补证尚未完成');
    }
    if (result.status === 'source_insufficient' && !members.length
      && !result.clueDispositions.some(item => item.disposition === 'source_insufficient' && item.candidateIds.length)) {
      invalid('剧情事件来源不足必须明确受影响候选及对应线索');
    }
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
    if (result.clueDispositions.length) invalid('裁决不能伪造新的覆盖处置账');
    if (result.handledEventIds.length) invalid('身份裁决不能伪造剧情事件覆盖账');
    if (result.coverage.length) invalid('身份裁决不能伪造新的覆盖账');
    for (const operation of result.operations) {
      if (new Set(operation.defaultAssessment.evidenceIds).size !== operation.defaultAssessment.evidenceIds.length) invalid('默认形态依据编号不能重复');
      if (operation.defaultAssessment.evidenceIds.some(id => !validation.evidenceIds?.includes(id))) invalid('默认形态依据必须来自本次已提供的原文');
      if (operation.defaultAssessment.status !== 'undetermined' && !operation.defaultAssessment.evidenceIds.length) invalid('明确默认形态判断必须附原文依据');
    }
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
    if (result.status === 'source_insufficient' && !checked.operations.some(op => op.decision === 'pending')) invalid('来源不足必须保留对应待核对资产，不能自动全部判为新资产');
    result = { ...result, operations: checked.operations };
  }
  return result;
}
