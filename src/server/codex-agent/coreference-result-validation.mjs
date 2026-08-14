import { workerError } from './worker-errors.mjs';


const SUBJECT_CATEGORIES = new Set(['characters', 'creatures', 'extras']);

const invalid = (message) => {
  throw workerError('INVALID_AGENT_RESULT', message);
};

const requireTrimmedText = (value, label) => {
  if (typeof value !== 'string' || !value.trim()) invalid(`${label} 不能为空`);
};

export const validateCandidateAnalysisSemantics = (analysis) => {
  for (const [index, fact] of analysis.scriptAnalysis.entries()) {
    requireTrimmedText(fact.item, `scriptAnalysis[${index}].item`);
    requireTrimmedText(fact.content, `scriptAnalysis[${index}].content`);
  }
  for (const [category, records] of Object.entries(analysis.candidates)) {
    const orders = new Set();
    for (const [index, record] of records.entries()) {
      const label = `candidates.${category}[${index}]`;
      requireTrimmedText(record.proposedName, `${label}.proposedName`);
      requireTrimmedText(record.scriptSetting, `${label}.scriptSetting`);
      if (orders.has(record.firstRequiredOrder)) {
        invalid(`candidates.${category}.firstRequiredOrder 不得重复`);
      }
      orders.add(record.firstRequiredOrder);
      for (const [aliasIndex, alias] of record.aliases.entries()) {
        requireTrimmedText(alias, `${label}.aliases[${aliasIndex}]`);
      }
      if (SUBJECT_CATEGORIES.has(category)) {
        const factionParts = typeof record.faction === 'string' ? record.faction.split('｜') : [];
        if (factionParts.length !== 2 || factionParts.some((part) => !part.trim())) {
          invalid(`${label}.faction 必须且只能包含一个全角｜，两侧均不能为空`);
        }
      }
      for (const [mentionIndex, mention] of record.mentions.entries()) {
        requireTrimmedText(mention.surface, `${label}.mentions[${mentionIndex}].surface`);
      }
      for (const [linkIndex, link] of record.explicitIdentityLinks.entries()) {
        requireTrimmedText(link.targetText, `${label}.explicitIdentityLinks[${linkIndex}].targetText`);
      }
    }
  }
  for (const [index, exclusion] of analysis.exclusions.entries()) {
    requireTrimmedText(exclusion.item, `exclusions[${index}].item`);
    requireTrimmedText(exclusion.reason, `exclusions[${index}].reason`);
  }
  return analysis;
};

export const validateCoreferenceDecisionSemantics = (decision, casePackage) => {
  const candidates = new Map(
    casePackage.candidates.map((candidate) => [candidate.candidateId, candidate])
  );
  if (candidates.size !== casePackage.candidates.length) {
    invalid('身份与视觉形态案件不得包含重复 candidateId');
  }
  const requireCandidate = (candidateId, label) => {
    const candidate = candidates.get(candidateId);
    if (!candidate) invalid(`${label} 引用了案件外候选`);
    return candidate;
  };
  const validateCandidateGroup = (group, label, allowedCandidateIds = null) => {
    if (!Array.isArray(group.candidateIds) || group.candidateIds.length === 0) {
      invalid(`${label}.candidateIds 不能为空`);
    }
    const memberIds = new Set();
    for (const candidateId of group.candidateIds) {
      requireCandidate(candidateId, `${label}.candidateIds`);
      if (allowedCandidateIds && !allowedCandidateIds.has(candidateId)) {
        invalid(`${label}.candidateIds 必须属于上级实体`);
      }
      if (memberIds.has(candidateId)) invalid(`${label}.candidateIds 不得重复`);
      memberIds.add(candidateId);
    }
    if (!memberIds.has(group.canonicalCandidateId)) {
      invalid(`${label}.canonicalCandidateId 必须属于本组`);
    }
    const allowedNames = new Set([...memberIds].flatMap((candidateId) => {
      const candidate = requireCandidate(candidateId, label);
      return [candidate.proposedName, ...(candidate.aliases ?? [])];
    }));
    if (!allowedNames.has(group.canonicalName)) {
      invalid(`${label}.canonicalName 必须来自本组候选名称或别名`);
    }
    if (!Array.isArray(group.supportingEvidenceIds)
      || group.supportingEvidenceIds.length === 0) {
      invalid(`${label}.supportingEvidenceIds 不能为空`);
    }
    const allowedEvidence = new Set([...memberIds].flatMap((candidateId) => (
      (requireCandidate(candidateId, label).evidence ?? []).map((item) => item.blockId)
    )));
    const seenEvidence = new Set();
    for (const blockId of group.supportingEvidenceIds) {
      if (!allowedEvidence.has(blockId)) {
        invalid(`${label}.supportingEvidenceIds 必须来自本组证据`);
      }
      if (seenEvidence.has(blockId)) {
        invalid(`${label}.supportingEvidenceIds 不得重复`);
      }
      seenEvidence.add(blockId);
    }
    return memberIds;
  };

  const assigned = new Set();
  if (!Array.isArray(decision.entities)) invalid('entities 必须是数组');
  for (const [index, entity] of decision.entities.entries()) {
    const label = `entities[${index}]`;
    const memberIds = validateCandidateGroup(entity, label);
    const categories = new Set([...memberIds].map(
      (candidateId) => requireCandidate(candidateId, label).category
    ));
    if (categories.size > 1 && [...categories].some((category) => !SUBJECT_CATEGORIES.has(category))) {
      invalid(`${label} 不得把场景或道具与其他类别合并`);
    }
    for (const candidateId of memberIds) {
      if (assigned.has(candidateId)) invalid('entities 不得重复使用同一候选');
      assigned.add(candidateId);
    }

    if (!Array.isArray(entity.visualForms) || entity.visualForms.length === 0) {
      invalid(`${label}.visualForms 不能为空`);
    }
    const visualAssigned = new Set();
    for (const [formIndex, visualForm] of entity.visualForms.entries()) {
      const formLabel = `${label}.visualForms[${formIndex}]`;
      const formMemberIds = validateCandidateGroup(visualForm, formLabel, memberIds);
      for (const candidateId of formMemberIds) {
        if (visualAssigned.has(candidateId)) {
          invalid(`${label}.visualForms 不得重复使用同一候选`);
        }
        visualAssigned.add(candidateId);
      }
    }
    if (visualAssigned.size !== memberIds.size
      || [...memberIds].some((candidateId) => !visualAssigned.has(candidateId))) {
      invalid(`${label}.visualForms 必须无遗漏覆盖本实体全部候选`);
    }
  }

  if (!Array.isArray(decision.uncertainCandidates)) {
    invalid('uncertainCandidates 必须是数组');
  }
  for (const [index, uncertain] of decision.uncertainCandidates.entries()) {
    const label = `uncertainCandidates[${index}]`;
    const candidate = requireCandidate(uncertain.candidateId, `${label}.candidateId`);
    if (assigned.has(uncertain.candidateId)) {
      invalid('同一候选不能同时属于 entities 和 uncertainCandidates');
    }
    if (!Array.isArray(uncertain.supportingEvidenceIds)
      || uncertain.supportingEvidenceIds.length === 0) {
      invalid(`${label}.supportingEvidenceIds 不能为空`);
    }
    const allowedEvidence = new Set((candidate.evidence ?? []).map((item) => item.blockId));
    const seenEvidence = new Set();
    for (const blockId of uncertain.supportingEvidenceIds) {
      if (!allowedEvidence.has(blockId)) {
        invalid(`${label}.supportingEvidenceIds 必须来自本候选证据`);
      }
      if (seenEvidence.has(blockId)) {
        invalid(`${label}.supportingEvidenceIds 不得重复`);
      }
      seenEvidence.add(blockId);
    }
    assigned.add(uncertain.candidateId);
  }
  if (assigned.size !== candidates.size
    || [...candidates.keys()].some((candidateId) => !assigned.has(candidateId))) {
    invalid('entities 与 uncertainCandidates 必须无重复、无遗漏覆盖案件全部候选');
  }
  return decision;
};
