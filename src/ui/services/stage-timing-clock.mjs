const scheduleInterval = (listener, delayMs) => globalThis.setInterval(listener, delayMs)
const cancelInterval = (timer) => globalThis.clearInterval(timer)

export function createStageTimingClock({
  now = Date.now,
  schedule = scheduleInterval,
  cancel = cancelInterval,
} = {}) {
  let snapshot = now()
  let timer = null
  const listeners = new Set()

  const tick = () => {
    snapshot = now()
    for (const listener of [...listeners]) listener()
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      const entry = () => listener()
      const shouldStart = listeners.size === 0
      listeners.add(entry)
      if (shouldStart) {
        snapshot = now()
        timer = schedule(tick, 1_000)
      }
      let active = true
      return () => {
        if (!active) return
        active = false
        listeners.delete(entry)
        if (listeners.size === 0 && timer !== null) {
          cancel(timer)
          timer = null
        }
      }
    },
  }
}
