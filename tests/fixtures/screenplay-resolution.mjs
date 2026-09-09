export const resolutionResultFixture = taskId => ({ taskId, status: 'decided', reason: '', operations: [],
  associations: [], requestedContexts: [], coverage: [], handledEventIds: [] });

export function coverageAnswerFixture(input) {
  return { results: [{ ...resolutionResultFixture(input.taskId), coverage: input.focus.map(item => ({
    candidateId: item.candidateId, handledClueIds: item.clueIds })), handledEventIds: (input.events ?? []).map(event => event.eventId) }] };
}

export function resolutionAnswerFixture(input, answerCase) {
  if (input.phase === 'association_coverage') return coverageAnswerFixture(input);
  return { results: input.cases.map(item => ({ ...resolutionResultFixture(item.taskId),
    ...answerCase({ ...input, ...item }), taskId: item.taskId })) };
}
