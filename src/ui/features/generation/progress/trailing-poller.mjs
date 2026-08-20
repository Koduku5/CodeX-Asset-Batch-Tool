/** A restart-safe trailing poller: the next request is scheduled only after the current one settles. */
export function createTrailingPoller({ run, delay = 2_000, schedule, cancel }) {
  let active = false
  let epoch = 0
  let timer = null

  const tick = async (requestedEpoch) => {
    if (!active || requestedEpoch !== epoch) return
    await run()
    if (!active || requestedEpoch !== epoch) return
    timer = schedule(() => { void tick(requestedEpoch) }, delay)
  }

  return Object.freeze({
    start() {
      if (active) return
      active = true
      epoch += 1
      void tick(epoch)
    },
    stop() {
      active = false
      epoch += 1
      if (timer !== null) cancel(timer)
      timer = null
    },
  })
}
