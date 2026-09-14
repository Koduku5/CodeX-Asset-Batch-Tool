import { workbenchQuote } from './production-workbench-evidence.mjs';

// Resolve only an extraction's explicit local target through current review
// ownership. Names never establish identity; review edits recompute the mapping.
export function projectWorkbenchPersonFacts(assets, candidates, document, unavailableSourceReason = null, directory = null) {
  const byCandidate = new Map(candidates.map(candidate => [candidate.candidateId, candidate]));
  const bindings = new Map((directory?.bindings ?? []).map(binding => [binding.candidateId, binding.entityId]));
  const facts = new Map((directory?.entities ?? []).flatMap(entity => [...entity.identityFacts, ...entity.relationships]).map(fact => [fact.factId, fact]));
  const canonical = fact => fact.existingFactId && facts.has(fact.existingFactId)
    ? { ...facts.get(fact.existingFactId), evidence: fact.evidence } : fact;
  const owners = new Map();
  for (const asset of assets) for (const id of asset.candidateIds ?? []) {
    const localId = byCandidate.get(id)?.entity?.localId;
    if (!localId) continue;
    const rows = owners.get(localId) ?? [];
    rows.push(asset); owners.set(localId, rows);
    const linked = bindings.get(id);
    if (linked) owners.set(linked, [...(owners.get(linked) ?? []), asset]);
  }
  const checked = (candidate, quotes) => quotes.map(quote => workbenchQuote(document, quote, candidate.episodeIndex)).filter(Boolean);
  const mergeFacts = (facts, keyOf) => {
    const grouped = new Map();
    for (const fact of facts) {
      if (!fact.evidence.length) continue;
      const key = keyOf(fact), previous = grouped.get(key);
      grouped.set(key, { ...fact, evidence: [...new Map([...(previous?.evidence ?? []), ...fact.evidence]
        .map(quote => [JSON.stringify(quote), quote])).values()] });
    }
    return [...grouped.values()];
  };
  return assets.map(asset => {
    if (unavailableSourceReason || (asset.candidateIds ?? []).some(id => !byCandidate.has(id))) return { ...asset, identityFacts: [], relationships: [] };
    const ids = new Set(assets.filter(other => other === asset || (asset.entityId && other.entityId === asset.entityId))
      .flatMap(other => other.candidateIds ?? []));
    const members = [...ids].map(id => byCandidate.get(id)).filter(Boolean);
    const identityFacts = members.flatMap(candidate => (candidate.entity?.identityFacts ?? []).map(fact => ({
      ...canonical(fact), evidence: checked(candidate, fact.evidence)
    })));
    const relationships = members.flatMap(candidate => (candidate.entity?.relationships ?? []).map(fact => {
      const normalized = canonical(fact);
      const targetOwners = owners.get(normalized.targetEntityId ?? fact.existingTargetEntityId ?? fact.targetLocalId) ?? [];
      const targets = new Set(targetOwners.map(owner => owner.entityId));
      const targetEntityId = targets.size === 1 && !targets.has(asset.entityId) && targetOwners.every(owner => owner.identity?.decision !== 'pending')
        ? [...targets][0] : null;
      return { targetName: targetEntityId ? targetOwners[0].entityName : normalized.targetName, targetEntityId, relation: normalized.relation, qualification: normalized.qualification,
        evidence: checked(candidate, fact.evidence) };
    }));
    return { ...asset,
      identityFacts: mergeFacts(identityFacts, fact => JSON.stringify([fact.statement, fact.qualification])),
      relationships: mergeFacts(relationships, fact => JSON.stringify([fact.targetEntityId, fact.targetName, fact.relation, fact.qualification]))
    };
  });
}
