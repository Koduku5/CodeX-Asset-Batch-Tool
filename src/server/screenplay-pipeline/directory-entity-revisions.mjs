import { fail } from './contracts.mjs';
import { jsonSha256 } from './episode-candidate-schema.mjs';

export const directoryUnion = (left, right) => [...new Map([...left, ...right].map(value => [jsonSha256(value), value])).values()];
const stableId = (kind, value) => `${kind}-${jsonSha256(value).slice(0, 24)}`;
export const directoryEntityId = (source, candidate) => candidate.association.entityId
  ?? stableId('entity', [source, candidate.entity?.localId ?? candidate.candidateId]);

// Original assertions never change. Bindings and named revisions explain how
// each assertion contributes to the current view after a merge or split.
export function reviseDirectoryEntities(result, previous) {
  const entities = new Map((previous?.entities ?? []).map(entity => [entity.entityId, structuredClone(entity)]));
  const assertions = [...(previous?.assertions ?? []), ...structuredClone(result.candidates)];
  const bindings = structuredClone(previous?.bindings ?? []);
  const revisions = structuredClone(previous?.revisions ?? []);
  const handled = new Set();
  for (const candidate of result.candidates) {
    const entityId = directoryEntityId(result.sourceFingerprint, candidate);
    if (candidate.association.entityId && !previous?.entities.some(e => e.entityId === entityId
      && !e.redirectTo && e.category === candidate.category)) fail('EPISODE_DIRECTORY_REFERENCE_INVALID', '已有实体引用失效或类别不符');
    if (!entities.has(entityId)) entities.set(entityId, { entityId, category: candidate.category,
      name: candidate.entity?.name ?? candidate.proposedName, aliases: [], identityFacts: [], relationships: [], evidence: [] });
    const selected = candidate.association.visualId;
    if (selected && !previous?.visuals.some(v => v.visualId === selected && v.entityId === entityId)) {
      fail('EPISODE_DIRECTORY_REFERENCE_INVALID', '已有视觉引用不存在或不属于该实体');
    }
    bindings.push({ candidateId: candidate.candidateId, entityId,
      visualId: selected ?? stableId('visual', [result.sourceFingerprint, candidate.candidateId]) });
    const change = candidate.entity?.revision;
    if (!change || handled.has(candidate.entity.localId)) continue;
    if (entities.get(entityId)?.seriesEntityId || change.mergeEntityIds.some(id => entities.get(id)?.seriesEntityId)
      || change.moveCandidateIds.some(id => entities.get(bindings.find(binding => binding.candidateId === id)?.entityId)?.seriesEntityId)) {
      fail('EPISODE_DIRECTORY_REVISION_INVALID', '冻结系列定义只读，来源冲突须在审核中明确处理');
    }
    handled.add(candidate.entity.localId);
    if (!change.evidence?.length || new Set(change.mergeEntityIds).size !== change.mergeEntityIds.length
      || new Set(change.moveCandidateIds).size !== change.moveCandidateIds.length) {
      fail('EPISODE_DIRECTORY_REVISION_INVALID', '目录修订必须有原文依据和唯一引用');
    }
    const affected = new Set([entityId]);
    for (const sourceId of change.mergeEntityIds) {
      const source = entities.get(sourceId);
      if (!source || source.redirectTo || sourceId === entityId || source.category !== candidate.category
        || !previous?.entities.some(e => e.entityId === sourceId)) {
        fail('EPISODE_DIRECTORY_REFERENCE_INVALID', '合并来源实体引用无效');
      }
      source.redirectTo = entityId;
      affected.add(sourceId);
      for (const binding of bindings) if (binding.entityId === sourceId) binding.entityId = entityId;
    }
    for (const candidateId of change.moveCandidateIds) {
      const binding = bindings.find(b => b.candidateId === candidateId);
      if (!binding || !previous?.bindings.some(b => b.candidateId === candidateId)
        || binding.entityId === entityId || entities.get(binding.entityId)?.category !== candidate.category) {
        fail('EPISODE_DIRECTORY_REFERENCE_INVALID', '拆分来源候选引用无效');
      }
      affected.add(binding.entityId);
      binding.entityId = entityId;
      binding.visualId = stableId('visual', [binding.visualId, entityId]);
    }
    const entity = entities.get(entityId);
    const beforeName = entity.name;
    if (change.canonicalName !== null) {
      if (!change.canonicalName?.trim()) fail('EPISODE_DIRECTORY_REVISION_INVALID', '规范名不能为空');
      entity.name = change.canonicalName.trim();
    }
    revisions.push({ revisionId: stableId('revision', [result.sourceFingerprint, candidate.candidateId, change]),
      episodeIndex: result.episodeIndex, entityId, beforeName, ...structuredClone(change),
      affectedEntityIds: [...affected], invalidated: ['description', 'occurrences', 'importance'] });
  }
  const byCandidate = new Map(bindings.map(b => [b.candidateId, b]));
  const byLocal = new Map(assertions.filter(a => a.entity).map(a => [a.entity.localId, byCandidate.get(a.candidateId).entityId]));
  const originalByLocal = new Map(assertions.filter(a => a.entity)
    .map(a => [a.entity.localId, directoryEntityId(result.sourceFingerprint, a)]));
  const currentId = id => {
    const seen = new Set();
    while (entities.get(id)?.redirectTo) {
      if (seen.has(id)) fail('EPISODE_DIRECTORY_REVISION_INVALID', '实体修订引用成环');
      seen.add(id); id = entities.get(id).redirectTo;
    }
    return id;
  };
  // Rebuild from assertions after rebinding so a split removes only the moved
  // contributions. Qualification and relationship direction are key material.
  for (const entity of entities.values()) {
    entity.aliases = []; entity.identityFacts = []; entity.relationships = []; entity.evidence = [];
  }
  const factArchive = structuredClone(previous?.factArchive ?? []);
  for (const entity of previous?.entities ?? []) for (const kind of ['identityFacts', 'relationships']) {
    for (const fact of entity[kind]) if (!factArchive.some(item => item.fact.factId === fact.factId)) {
      factArchive.push({ entityId: entity.entityId, kind, fact: structuredClone(fact) });
    }
  }
  const newCandidates = new Set(result.candidates.map(c => c.candidateId));
  const currentFacts = new Map((previous?.entities ?? []).flatMap(entity =>
    ['identityFacts', 'relationships'].flatMap(kind => entity[kind].map(fact =>
      [fact.factId, { entityId: entity.entityId, kind, fact }]))));
  const addFact = (entity, kind, fact, isNew, originalTargetId = fact.targetEntityId) => {
    const { evidence, existingFactId, ...meaning } = fact;
    const archived = existingFactId ? factArchive.find(item => item.kind === kind && item.fact.factId === existingFactId) : null;
    const current = currentFacts.get(existingFactId);
    const reference = isNew && current?.kind === kind ? current : archived;
    // New references address the directory presented to that episode. During
    // replay, earlier assertions may already have rebound the same fact after a split.
    const previousFact = !isNew && existingFactId
      ? entity[kind].find(item => item.factId === existingFactId) ?? reference?.fact : reference?.fact;
    const resolvesTarget = kind === 'relationships' && previousFact?.targetEntityId === null
      && fact.targetEntityId && previousFact.relation === fact.relation && evidence.length > 0;
    if (existingFactId && (!previousFact || isNew && currentId(reference.entityId) !== entity.entityId || previousFact.qualification !== fact.qualification
      || kind === 'relationships' && (previousFact.relation !== fact.relation
        || isNew && currentId(previousFact.targetEntityId) !== fact.targetEntityId && !resolvesTarget))) {
      fail('EPISODE_DIRECTORY_REFERENCE_INVALID', '规范事实引用无效，不能合并不同限定或关系方向');
    }
    const canonical = previousFact ? Object.fromEntries(Object.entries(previousFact).filter(([key]) => !['evidence', 'factId'].includes(key))) : meaning;
    if (resolvesTarget) canonical.targetEntityId = fact.targetEntityId;
    if (kind === 'relationships' && canonical.targetEntityId) canonical.targetEntityId = currentId(canonical.targetEntityId);
    if (kind === 'relationships' && canonical.targetEntityId) canonical.targetName = entities.get(canonical.targetEntityId)?.name ?? canonical.targetName;
    const identity = kind === 'relationships' && canonical.targetEntityId
      ? { ...canonical, targetEntityId: originalTargetId, targetName: '' } : canonical;
    const factId = previousFact?.factId ?? stableId('fact', [entity.entityId, kind, identity]);
    const found = entity[kind].find(f => f.factId === factId);
    if (found) {
      if (kind === 'relationships' && canonical.targetEntityId) {
        if (found.targetEntityId && found.targetEntityId !== canonical.targetEntityId) {
          fail('EPISODE_DIRECTORY_REFERENCE_INVALID', '规范事实引用无效，不能替换已关联的关系对象');
        }
        found.targetEntityId = canonical.targetEntityId;
        found.targetName = canonical.targetName;
      }
      found.evidence = directoryUnion(found.evidence, evidence);
    }
    else entity[kind].push({ ...canonical, factId, evidence: structuredClone(evidence) });
  };
  for (const assertion of assertions) {
    const entity = entities.get(byCandidate.get(assertion.candidateId).entityId);
    const source = assertion.entity;
    if (!source) continue;
    entity.evidence = directoryUnion(entity.evidence, source.evidence);
    for (const alias of [...source.aliases, ...(source.name !== entity.name ? [{ name: source.name, evidence: source.evidence }] : [])]) {
      const found = entity.aliases.find(a => a.name === alias.name);
      if (found) found.evidence = directoryUnion(found.evidence, alias.evidence);
      else entity.aliases.push(structuredClone(alias));
    }
    for (const fact of source.identityFacts ?? []) addFact(entity, 'identityFacts', fact, newCandidates.has(assertion.candidateId));
    for (const fact of source.relationships ?? []) {
      const { targetLocalId, existingTargetEntityId, ...rest } = fact;
      const targetEntityId = currentId(existingTargetEntityId ?? byLocal.get(targetLocalId) ?? null);
      const originalTargetId = existingTargetEntityId ?? originalByLocal.get(targetLocalId) ?? null;
      if (existingTargetEntityId && !entities.has(targetEntityId)) fail('EPISODE_DIRECTORY_REFERENCE_INVALID', '关系目标实体引用不存在');
      if (targetEntityId === entity.entityId) fail('EPISODE_DIRECTORY_REFERENCE_INVALID', '合并后关系不能自指');
      addFact(entity, 'relationships', { ...rest, targetEntityId,
        targetName: entities.get(targetEntityId)?.name ?? fact.targetName }, newCandidates.has(assertion.candidateId), originalTargetId);
    }
  }
  return { entities: [...entities.values()], assertions, bindings, revisions, factArchive };
}
