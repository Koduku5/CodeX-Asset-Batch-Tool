const EMPTY = Symbol('latest-pending-write.empty')

/**
 * Runs at most one write at a time and retains only the newest snapshot queued
 * behind it. Intermediate snapshots are deliberately superseded.
 */
export function createLatestPendingWrite(write) {
  if (typeof write !== 'function') throw new TypeError('write must be a function')
  let active = false
  let pending = EMPTY
  let idleWaiters = []

  const drain = async () => {
    while (pending !== EMPTY) {
      const snapshot = pending
      pending = EMPTY
      await write(snapshot)
    }
    active = false
    const waiters = idleWaiters
    idleWaiters = []
    for (const resolve of waiters) resolve()
  }

  return Object.freeze({
    enqueue(snapshot) {
      pending = snapshot
      if (active) return
      active = true
      void drain()
    },
    hasPending: () => pending !== EMPTY,
    isActive: () => active,
    whenIdle: () => active
      ? new Promise((resolve) => idleWaiters.push(resolve))
      : Promise.resolve(),
  })
}
