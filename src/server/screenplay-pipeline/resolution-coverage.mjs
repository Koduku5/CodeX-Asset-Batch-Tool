// Coverage findings remain obligations until an evidence-backed result resolves
// them. A later singleton/new operation is not evidence that a pointer vanished.
export function recordCoverageResults(state, outputs) {
  state.clueDispositions ??= {};
  for (const { result, task } of outputs) {
    for (const item of result.clueDispositions) {
      const previous = state.clueDispositions[item.clueId];
      state.clueDispositions[item.clueId] = previous?.unresolved && item.disposition !== 'source_insufficient'
        ? { ...previous, latestCoverage: { ...item, resultKey: task.resultKey } }
        : { ...item, resultKey: task.resultKey, ...(item.disposition === 'source_insufficient' ? { unresolved: true } : {}) };
    }
    // A task-level insufficiency also remains visible even if no identity quote
    // existed (for example, a name with a missing source archive).
    if (result.status === 'source_insufficient' && !result.clueDispositions.some(item => item.disposition === 'source_insufficient')) {
      const id = `coverage:${task.taskId}`;
      state.clueDispositions[id] = { clueId: id, disposition: 'source_insufficient', unresolved: true,
        reason: result.reason, candidateIds: task.validation.members.map(member => member.candidateId), resultKey: task.resultKey };
    }
  }
}

export function unresolvedCoverage(state, candidateIds) {
  return Object.values(state.clueDispositions ?? {}).filter(item => item.unresolved
    && item.candidateIds.some(id => candidateIds.includes(id)));
}

export function applyCoverageObligations(results, state) {
  return results.flatMap(result => {
    const resolved = new Set((result.resolvedClues ?? []).map(item => item.clueId));
    return result.operations.map(operation => {
      const unresolved = unresolvedCoverage(state, operation.candidateIds).filter(item => !resolved.has(item.clueId));
      const rationale = [...new Set([...(operation.reviewReasons.length && result.reason.trim() ? [result.reason] : []),
        ...unresolved.map(item => item.reason)])].join('\n');
      return { ...operation, ...(unresolved.length ? { decision: 'pending', visualId: '', visualVersion: 0,
        reviewReasons: [...new Set([...operation.reviewReasons, 'identity'])] } : {}),
        ...(rationale ? { reviewRationale: rationale } : {}) };
    });
  });
}

export function queryProof(input) {
  // Index revisions and uninspected weak tails are audit data, not grounds for
  // rerunning an unchanged comparison. Necessary scope and loaded facts are.
  const { retrievalQueries = [], ...material } = input;
  return { ...material, retrievalQueries: retrievalQueries.map(({ indexRevision, revisionId, uninspectedCount,
    totalHits, ...query }) => query) };
}
