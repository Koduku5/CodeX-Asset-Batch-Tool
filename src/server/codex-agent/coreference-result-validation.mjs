import { workerError } from './worker-errors.mjs';


const SUBJECT_CATEGORIES = new Set(['characters', 'creatures', 'extras']);
const VISUAL_EVIDENCE_MODES = new Set(['explicit', 'unspecified']);
const UNSPECIFIED_VISUAL_SETTING = '原文未提供当前候选可用于区分视觉形态的具体外观信息。';

const invalid = (message) => {
  throw workerError('INVALID_AGENT_RESULT', message);
};

const requireTrimmedText = (value, label) => {
  if (typeof value !== 'string' || !value.trim()) invalid(`${label} 不能为空`);
};

const normalizedName = (value) => value.normalize('NFKC').replace(
  /[\s\u3000\-—_·•,，。.!！?？:：;；'"“”‘’（）()【】\[\]《》<>]+/gu,
  ''
).toLowerCase();

export const validateCandidateAnalysisSemantics = (analysis) => {
  for (const [index, fact] of analysis.scriptAnalysis.entries()) {
    requireTrimmedText(fact.item, `scriptAnalysis[${index}].item`);
    requireTrimmedText(fact.content, `scriptAnalysis[${index}].content`);
  }
  for (const [category, records] of Object.entries(analysis.candidates)) {
    const orders = new Set();
    for (const [index, record] of records.entries()) {
      const label = `candidates.${category}[${index}]`;
      requireTrimmedText(record.scriptSetting, `${label}.scriptSetting`);
      if (!VISUAL_EVIDENCE_MODES.has(record.visualEvidenceMode)) {
        invalid(`${label}.visualEvidenceMode 必须是 explicit 或 unspecified`);
      }
      if (record.visualEvidenceMode === 'unspecified'
        && record.scriptSetting.trim() !== UNSPECIFIED_VISUAL_SETTING) {
        invalid(`${label}.visualEvidenceMode 为 unspecified 时必须使用固定的无视觉信息说明`);
      }
      if (record.visualEvidenceMode === 'explicit'
        && record.scriptSetting.trim() === UNSPECIFIED_VISUAL_SETTING) {
        invalid(`${label}.visualEvidenceMode 为 explicit 时必须填写原文明示的具体视觉形态`);
      }
      if (orders.has(record.firstRequiredOrder)) {
        invalid(`candidates.${category}.firstRequiredOrder 不得重复`);
      }
      orders.add(record.firstRequiredOrder);
      if (!Array.isArray(record.nameClaims) || record.nameClaims.length === 0) {
        invalid(`${label}.nameClaims 不能为空`);
      }
      const names = new Set();
      for (const [claimIndex, claim] of record.nameClaims.entries()) {
        const claimLabel = `${label}.nameClaims[${claimIndex}]`;
        requireTrimmedText(claim.text, `${claimLabel}.text`);
        const expectedRole = claimIndex === 0 ? 'primary' : 'alias';
        if (claim.role !== expectedRole) {
          invalid(`${label}.nameClaims 第一项必须是 primary，其余项必须是 alias`);
        }
        const normalized = normalizedName(claim.text);
        if (!normalized || names.has(normalized)) {
          invalid(`${label}.nameClaims 的称呼不得为空或标准化后重复`);
        }
        names.add(normalized);
      }
      if (SUBJECT_CATEGORIES.has(category)) {
        const factionParts = typeof record.faction === 'string' ? record.faction.split('｜') : [];
        if (factionParts.length !== 2 || factionParts.some((part) => !part.trim())) {
          invalid(`${label}.faction 必须且只能包含一个全角｜，两侧均不能为空`);
        }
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
  for (const candidate of candidates.values()) {
    if (!VISUAL_EVIDENCE_MODES.has(candidate.visualEvidenceMode)) {
      invalid('身份与视觉形态案件包含无效 visualEvidenceMode');
    }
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
    const entityExplicitIds = new Set([...memberIds].filter(
      (candidateId) => requireCandidate(candidateId, label).visualEvidenceMode === 'explicit'
    ));
    if (entityExplicitIds.size === 0 && entity.visualForms.length !== 1) {
      invalid(`${label} 没有明确视觉证据时只能保留一个基准 visualForm`);
    }
    const visualAssigned = new Set();
    for (const [formIndex, visualForm] of entity.visualForms.entries()) {
      const formLabel = `${label}.visualForms[${formIndex}]`;
      const formMemberIds = validateCandidateGroup(visualForm, formLabel, memberIds);
      const formExplicitIds = new Set([...formMemberIds].filter(
        (candidateId) => entityExplicitIds.has(candidateId)
      ));
      if (entityExplicitIds.size > 0 && formExplicitIds.size === 0) {
        invalid(`${formLabel} 不能由 unspecified 候选单独建立视觉形态`);
      }
      if (formExplicitIds.size > 0) {
        if (!formExplicitIds.has(visualForm.canonicalCandidateId)) {
          invalid(`${formLabel}.canonicalCandidateId 必须选择有明确视觉证据的候选`);
        }
        const explicitEvidence = new Set([...formExplicitIds].flatMap((candidateId) => (
          requireCandidate(candidateId, formLabel).evidenceBlockIds ?? []
        )));
        if (!visualForm.supportingEvidenceIds.some((blockId) => explicitEvidence.has(blockId))) {
          invalid(`${formLabel}.supportingEvidenceIds 必须包含明确视觉证据`);
        }
      }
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

  if (!Array.isArray(decision.uncertainIdentityCandidates)) {
    invalid('uncertainIdentityCandidates 必须是数组');
  }
  for (const [index, uncertain] of decision.uncertainIdentityCandidates.entries()) {
    const label = `uncertainIdentityCandidates[${index}]`;
    const candidate = requireCandidate(uncertain.candidateId, `${label}.candidateId`);
    if (assigned.has(uncertain.candidateId)) {
      invalid('同一候选不能同时属于 entities 和 uncertainIdentityCandidates');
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
    invalid('entities 与 uncertainIdentityCandidates 必须无重复、无遗漏覆盖案件全部候选');
  }
  return decision;
};

export const validateSemanticBridgeDecisionSemantics = (decision, bridgePackage) => {
  const components = new Map(
    bridgePackage.components.map((component) => [component.componentId, component])
  );
  if (components.size !== bridgePackage.components.length) {
    invalid('语义补漏案件不得包含重复 componentId');
  }
  const used = new Set();
  for (const [index, group] of decision.bridgeGroups.entries()) {
    const label = `bridgeGroups[${index}]`;
    if (!Array.isArray(group.componentIds) || group.componentIds.length < 2
      || group.componentIds.length > bridgePackage.maxGroupComponents) {
      invalid(`${label}.componentIds 数量无效`);
    }
    const episodes = new Set();
    for (const componentId of group.componentIds) {
      const component = components.get(componentId);
      if (!component) invalid(`${label}.componentIds 引用了案件外组件`);
      if (used.has(componentId)) invalid('同一语义补漏组件不得重复分组');
      used.add(componentId);
      for (const episode of component.episodes ?? []) episodes.add(episode);
    }
    if (episodes.size < 2) invalid(`${label} 必须连接不同集数`);
  }
  const candidates = new Map();
  const evidence = new Map();
  for (const fact of bridgePackage.identityFacts ?? []) {
    const item = typeof fact?.item === 'string' ? fact.item.trim() : '';
    const content = typeof fact?.content === 'string' ? fact.content.trim() : '';
    const text = `${item}：${content}`;
    if (typeof fact?.factId !== 'string' || !fact.factId || !item || !content
      || evidence.has(fact.factId)) {
      invalid('语义补漏案件 identityFacts 含无效或重复 factId');
    }
    evidence.set(fact.factId, text);
  }
  for (const component of bridgePackage.components) {
    for (const candidate of component.candidates ?? []) {
      if (typeof candidate?.candidateId !== 'string' || !candidate.candidateId
        || candidates.has(candidate.candidateId)) {
        invalid('语义补漏案件含无效或重复 candidateId');
      }
      candidates.set(candidate.candidateId, candidate);
      for (const item of candidate.identityEvidence ?? []) {
        if (typeof item?.refId !== 'string' || !item.refId
          || typeof item?.text !== 'string' || !item.text.trim()) {
          invalid('语义补漏案件 identityEvidence 无效');
        }
        const prior = evidence.get(item.refId);
        if (prior !== undefined && prior !== item.text.trim()) {
          invalid('语义补漏案件 identityEvidence refId 冲突');
        }
        evidence.set(item.refId, item.text.trim());
      }
    }
  }
  if (!Array.isArray(decision.aliasClaims)) invalid('aliasClaims 必须是数组');
  const aliasCounts = new Map();
  const seenClaims = new Set();
  for (const [index, claim] of decision.aliasClaims.entries()) {
    const label = `aliasClaims[${index}]`;
    const candidate = candidates.get(claim.targetCandidateId);
    requireTrimmedText(claim.alias, `${label}.alias`);
    requireTrimmedText(claim.context, `${label}.context`);
    if (!candidate) invalid(`${label}.targetCandidateId 引用了案件外候选`);
    if (!['attested', 'derived'].includes(claim.claimType)) {
      invalid(`${label}.claimType 无效`);
    }
    const count = (aliasCounts.get(claim.targetCandidateId) ?? 0) + 1;
    aliasCounts.set(claim.targetCandidateId, count);
    if (count > 16) invalid(`${label} 超过单候选别名声明上限`);
    const aliasKey = normalizedName(claim.alias);
    const existingNames = new Set((candidate.nameClaims ?? []).map(
      (item) => normalizedName(item.text ?? '')
    ));
    if (!aliasKey || existingNames.has(aliasKey)) {
      invalid(`${label} 不得为空或重复候选已有称呼`);
    }
    if (!Array.isArray(claim.evidenceRefs) || claim.evidenceRefs.length === 0
      || claim.evidenceRefs.length > 12) {
      invalid(`${label}.evidenceRefs 数量无效`);
    }
    const seenRefs = new Set();
    for (const refId of claim.evidenceRefs) {
      if (seenRefs.has(refId) || !evidence.has(refId)) {
        invalid(`${label}.evidenceRefs 含重复或案件外引用`);
      }
      seenRefs.add(refId);
    }
    if (claim.claimType === 'attested' && !claim.evidenceRefs.some(
      (refId) => normalizedName(evidence.get(refId)).includes(aliasKey)
    )) {
      invalid(`${label} 的 attested 别名未在所引证据中出现`);
    }
    const claimKey = [
      claim.targetCandidateId, aliasKey, claim.claimType, normalizedName(claim.context)
    ].join('\n');
    if (seenClaims.has(claimKey)) invalid('aliasClaims 不得重复');
    seenClaims.add(claimKey);
  }
  return decision;
};
