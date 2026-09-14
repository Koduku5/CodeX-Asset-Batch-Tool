export const cancellationIsPending = ({ retiredCalls = [], interruptions = [], episodeSessions = [] } = {}) => {
  if (interruptions.some(result => !['terminal_reconciled', 'dispatch_prevented'].includes(result.status))) return true;
  const terminal = new Set(interruptions.filter(result => result.status === 'terminal_reconciled')
    .map(result => `${result.threadId}\0${result.turnId}`));
  const terminalThreads = new Set(interruptions.filter(result => result.status === 'terminal_reconciled').map(result => result.threadId));
  const settledRequest = request => ['prepared', 'completed', 'failed'].includes(request.status)
    || (request.turnId ? terminal.has(`${request.threadId}\0${request.turnId}`) : terminalThreads.has(request.threadId));
  const unidentified = retiredCalls.filter(call => !call.turns?.length && !(call.kind === 'episode'
    && (call.key === 'category-pipelines'
      ? episodeSessions.every(session => Object.values(session.requests ?? {}).every(settledRequest))
      : episodeSessions.some(session => String(session.episodeIndex) === call.key
        && Object.values(session.requests ?? {}).length && Object.values(session.requests).every(settledRequest))))).length;
  if (episodeSessions.some(session => Object.values(session.requests ?? {}).some(request =>
    ['dispatched', 'running', 'outcome_unknown'].includes(request.status)
      && !(request.turnId ? terminal.has(`${request.threadId}\0${request.turnId}`) : terminalThreads.has(request.threadId))))) return true;
  return retiredCalls.some(call => call.turns?.some(turn => !terminal.has(`${turn.threadId}\0${turn.turnId}`)))
    || unidentified > interruptions.filter(result => result.status === 'dispatch_prevented').length;
};

export const screenplayCancellation = state => state?.lifecycle === 'cancelled'
  ? state.operations.findLast(operation => operation.action === 'cancel') ?? null : null;
