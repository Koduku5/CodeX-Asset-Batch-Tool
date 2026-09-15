const records = (value) => Array.isArray(value) ? value : [];

/**
 * @param {{
 *   run?: Record<string, unknown> | null,
 *   scheduling?: boolean,
 *   deliveryBusy?: boolean,
 *   loading?: boolean,
 *   reviewBusy?: boolean,
 *   deliveryFinished?: boolean,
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
  hasReview = false,
  completedEpisodes = 0
} = {}) => {
  const lifecycle = String(run?.lifecycle ?? 'prepared');
  const cancellationPending = lifecycle === 'cancelled' && run?.cancellationPending === true;
  const cancelledRestartable = lifecycle === 'cancelled' && !cancellationPending;
  const terminal = deliveryFinished || lifecycle === 'completed';
  const running = !terminal && (
    !cancelledRestartable && (cancellationPending || scheduling || deliveryBusy || records(run?.activeCalls).length > 0)
  );
  const busy = Boolean(loading || reviewBusy);
  return Object.freeze({
    running,
    busy,
    canCancel: Boolean(run) && !terminal && !cancelledRestartable,
    // Pausing is a durable run-control transition. It must stay available
    // while the run is open even when the scheduler has no observable active
    // call (for example between lane dispatches or during finalization).
    // Gating it on `running` made the only control that could stop that run
    // disappear exactly in those windows.
    canPause: Boolean(run) && lifecycle === 'running',
    canStart: cancelledRestartable ? true : !terminal && !running,
    intent: cancelledRestartable
      ? 'restart'
      : Boolean(run) || lifecycle === 'paused' || hasReview || completedEpisodes > 0
        ? 'resume'
        : 'start'
  });
};
