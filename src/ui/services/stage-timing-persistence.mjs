const SAVE_RETRY_DELAYS_MS = [0, 250, 1000]

const waitFor = (delayMs) => new Promise((resolve) => globalThis.setTimeout(resolve, delayMs))

export async function saveStageTimingsWithRetry(adapter, projectId, stages, wait = waitFor) {
  let lastError
  for (const delayMs of SAVE_RETRY_DELAYS_MS) {
    if (delayMs > 0) await wait(delayMs)
    try {
      return await adapter.saveStageTimings({ projectId, stages })
    } catch (error) {
      lastError = error
    }
  }
  throw lastError
}

export function createStageTimingSaveCoordinator({
  adapter,
  wait = waitFor,
  onError = (_projectId, _error, _signature) => {},
  onSaved = (_projectId, _signature) => {},
}) {
  const projects = new Map()

  const stateFor = (projectId) => {
    let state = projects.get(projectId)
    if (!state) {
      state = { activeSignature: null, pending: null, running: null, savedSignature: null }
      projects.set(projectId, state)
    }
    return state
  }

  const drain = async (projectId, state) => {
    while (state.pending) {
      const request = state.pending
      state.pending = null
      state.activeSignature = request.signature
      try {
        await saveStageTimingsWithRetry(adapter, projectId, request.stages, wait)
        state.savedSignature = request.signature
        onSaved(projectId, request.signature)
      } catch (error) {
        onError(projectId, error, request.signature)
      } finally {
        state.activeSignature = null
      }
    }
  }

  const request = (projectId, stages) => {
    const state = stateFor(projectId)
    const snapshot = { ...stages }
    const signature = JSON.stringify(snapshot)
    if (signature === state.activeSignature) {
      state.pending = null
      return state.running ?? Promise.resolve()
    }
    if (signature === state.savedSignature && !state.running) {
      return state.running ?? Promise.resolve()
    }
    if (signature !== state.pending?.signature) state.pending = { signature, stages: snapshot }
    if (!state.running) {
      state.running = drain(projectId, state).finally(() => {
        state.running = null
        const pending = state.pending
        if (pending) request(projectId, pending.stages)
      })
    }
    return state.running
  }

  return Object.freeze({
    request,
    seed(projectId, stages) {
      stateFor(projectId).savedSignature = JSON.stringify(stages)
    },
    remove(projectId) {
      const state = projects.get(projectId)
      if (state) state.pending = null
      projects.delete(projectId)
    },
    async flush(projectId) {
      const selected = projectId ? [projects.get(projectId)] : [...projects.values()]
      await Promise.all(selected.flatMap((state) => state?.running ? [state.running] : []))
    },
  })
}
