export const createPendingActivityPoller = ({
  hasPending,
  isClosed,
  isActive,
  onIdle,
  setTimer,
  clearTimer,
  intervalMs
}) => {
  if ([hasPending, isClosed, isActive, onIdle, setTimer, clearTimer].some(
    (dependency) => typeof dependency !== 'function'
  ) || !Number.isSafeInteger(intervalMs) || intervalMs < 1) {
    throw new TypeError('pending activity poller dependencies are invalid');
  }
  let timer = null;
  const cancel = () => {
    if (timer === null) return;
    clearTimer(timer);
    timer = null;
  };
  const schedule = () => {
    if (isClosed() || !hasPending() || timer !== null) return;
    timer = setTimer(() => {
      timer = null;
      void (async () => {
        if (isClosed() || !hasPending()) return;
        if (await isActive()) schedule();
        else await onIdle();
      })().catch(schedule);
    }, intervalMs);
  };
  return Object.freeze({ schedule, cancel });
};
