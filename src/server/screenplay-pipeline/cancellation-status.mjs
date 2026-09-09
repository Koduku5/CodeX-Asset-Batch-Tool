export const cancellationIsPending = ({ retiredCalls = [], interruptions = [], episodeSessions = [] } = {}) => {
  if (interruptions.some(result => !['terminal_reconciled', 'dispatch_prevented'].includes(result.status))) return true;
  const terminal = new Set(interruptions.filter(result => result.status === 'terminal_reconciled')
    .map(result => `${result.threadId}\0${result.turnId}`));
  const unidentified = retiredCalls.filter(call => !call.turns?.length).length;
  return episodeSessions.some(session => session.parentThreadId
      && !interruptions.some(result => result.threadId === session.parentThreadId
        && ['terminal_reconciled', 'dispatch_prevented'].includes(result.status)))
    || retiredCalls.some(call => call.turns?.some(turn => !terminal.has(`${turn.threadId}\0${turn.turnId}`)))
    || unidentified > interruptions.filter(result => result.status === 'dispatch_prevented').length;
};

export const screenplayCancellation = state => state?.lifecycle === 'cancelled'
  ? state.operations.findLast(operation => operation.action === 'cancel') ?? null : null;
