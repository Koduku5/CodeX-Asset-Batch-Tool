const records = (value) => Array.isArray(value) ? value : [];

/**
 * @param {{
 *   run?: Record<string, unknown> | null,
 *   scheduling?: boolean,
 *   deliveryBusy?: boolean,
 *   loading?: boolean,
 *   reviewBusy?: boolean,
 *   deliveryFinished?: boolean,
 *   completionRecoveryRequired?: boolean,
 *   hasReview?: boolean,
 *   completedEpisodes?: number
 * }} input
 */
export const deriveScreenplayTaskControl = ({
  run = null,
  scheduling = false,
  deliveryBusy = false,
  loading = false,
  reviewBusy = false,
  deliveryFinished = false,
  completionRecoveryRequired = false,
  hasReview = false,
  completedEpisodes = 0
} = {}) => {
  const lifecycle = String(run?.lifecycle ?? 'prepared');
  const cancellationPending = lifecycle === 'cancelled' && run?.cancellationPending === true;
  const terminal = deliveryFinished || lifecycle === 'completed' || lifecycle === 'cancelled' && !cancellationPending;
  const recoveryRequired = !terminal && completionRecoveryRequired === true;
  const running = !terminal && !recoveryRequired && (
    cancellationPending || scheduling || deliveryBusy || records(run?.activeCalls).length > 0
  );
  const busy = Boolean(loading || reviewBusy || (recoveryRequired && deliveryBusy));
  return Object.freeze({
    running,
    busy,
    canCancel: Boolean(run) && !terminal && !recoveryRequired,
    canPause: Boolean(run) && lifecycle === 'running' && running && !recoveryRequired,
    canStart: recoveryRequired ? !deliveryBusy : !terminal && !running,
    intent: recoveryRequired
      ? 'recover'
      : Boolean(run) || lifecycle === 'paused' || hasReview || completedEpisodes > 0
        ? 'resume'
        : 'start'
  });
};
