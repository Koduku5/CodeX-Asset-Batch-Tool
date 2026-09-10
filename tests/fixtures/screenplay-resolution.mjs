export const resolutionResultFixture = taskId => ({ taskId, status: 'decided', reason: '', operations: [],
  associations: [], requestedContexts: [], coverage: [], handledEventIds: [], clueDispositions: [],
  resolvedClues: [], candidateRepairRequests: [], retrievalRequests: [] });

export const defaultAssessmentFixture = () => ({ status: 'undetermined', reason: '测试未判断默认形态', evidenceIds: [], source: 'agent' });

export function coverageAnswerFixture(input) {
  return { results: [{ ...resolutionResultFixture(input.taskId), coverage: input.focus.map(item => ({
    candidateId: item.candidateId, handledClueIds: item.clueIds })), handledEventIds: (input.events ?? []).map(event => event.eventId),
    clueDispositions: [...new Set([...input.focus.flatMap(item => item.clueIds), ...(input.events ?? []).flatMap(event => event.clueIds)])]
      .map(clueId => ({ clueId, disposition: 'no_association', reason: '测试覆盖已读取，未提出额外关联',
        candidateIds: input.focus.filter(item => item.clueIds.includes(clueId)).map(item => item.candidateId) })) }] };
}

export function resolutionAnswerFixture(input, answerCase) {
  if (input.phase === 'association_coverage') return coverageAnswerFixture(input);
  return { results: input.cases.map(item => {
    const answer = { ...resolutionResultFixture(item.taskId), ...answerCase({ ...input, ...item }), taskId: item.taskId };
    answer.operations = answer.operations.map(op => ({ defaultAssessment: defaultAssessmentFixture(), ...op }));
    answer.requestedContexts = answer.requestedContexts.map(context => ({ sourceKind: 'current',
      sourceFingerprint: input.sourceFingerprint ?? item.candidates[0]?.sourceFingerprint, ...context }));
    return answer;
  }) };
}
