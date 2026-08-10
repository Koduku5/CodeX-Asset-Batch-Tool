import assert from 'node:assert/strict'
import test from 'node:test'

import {
  shouldAcceptProjectTask,
  watchTaskWithRecovery,
} from '../src/ui/services/task-watch-loop.mjs'

const task = (taskId, status, queuedAt, extra = {}) => ({ taskId, status, queuedAt, ...extra })

test('project task freshness rejects an older list response but accepts updates for the same task', () => {
  const current = task('task-new', 'running', '2026-08-09T10:00:02.000Z')
  const older = task('task-old', 'succeeded', '2026-08-09T10:00:01.000Z')
  const update = task('task-new', 'succeeded', '2026-08-09T10:00:02.000Z')

  assert.equal(shouldAcceptProjectTask(current, older), false)
  assert.equal(shouldAcceptProjectTask(current, update), true)
})

test('project task freshness does not regress pausing or terminal state for the same task', () => {
  const queuedAt = '2026-08-09T10:00:00.000Z'
  assert.equal(
    shouldAcceptProjectTask(task('task-a', 'pausing', queuedAt), task('task-a', 'running', queuedAt)),
    false,
  )
  assert.equal(
    shouldAcceptProjectTask(task('task-a', 'paused', queuedAt), task('task-a', 'pausing', queuedAt)),
    false,
  )
})

test('task watcher emits changed recovery data but skips an equivalent reconciliation', async () => {
  const running = task('task-a', 'running', '2026-08-09T10:00:00.000Z', { log: { text: 'first' } })
  const progressed = task('task-a', 'running', running.queuedAt, { log: { text: 'first\nsecond' } })
  const settled = task('task-a', 'succeeded', running.queuedAt, {
    finishedAt: '2026-08-09T10:00:05.000Z',
    log: progressed.log,
  })
  let getCalls = 0
  let listCalls = 0
  const updates = []

  const result = await watchTaskWithRecovery({
    initialTask: running,
    async getTask() {
      getCalls += 1
      if (getCalls <= 2) throw new Error('temporary poll outage')
      return settled
    },
    async listTasks() {
      listCalls += 1
      return { tasks: [listCalls === 1 ? running : progressed] }
    },
    onTask: (value) => updates.push({ status: value.status, text: value.log.text }),
    sleep: async () => {},
  })

  assert.equal(result.reason, 'settled')
  assert.equal(result.task.status, 'succeeded')
  assert.equal(listCalls, 2)
  assert.deepEqual(updates, [
    { status: 'running', text: 'first\nsecond' },
    { status: 'succeeded', text: 'first\nsecond' },
  ])
})

test('task watcher suppresses equivalent polls but emits nested log and terminal changes', async () => {
  const running = task('task-a', 'running', '2026-08-09T10:00:00.000Z', {
    log: { text: 'first', truncated: false },
  })
  const responses = [
    {
      log: { truncated: false, text: 'first' },
      queuedAt: running.queuedAt,
      status: 'running',
      taskId: running.taskId,
    },
    task('task-a', 'running', running.queuedAt, {
      log: { text: 'first\nsecond', truncated: false },
    }),
    task('task-a', 'succeeded', running.queuedAt, {
      finishedAt: '2026-08-09T10:00:05.000Z',
      log: { text: 'first\nsecond', truncated: false },
    }),
  ]
  const updates = []

  const result = await watchTaskWithRecovery({
    initialTask: running,
    getTask: async () => responses.shift(),
    listTasks: async () => ({ tasks: [] }),
    onTask: (value) => updates.push({ status: value.status, text: value.log.text }),
    sleep: async () => {},
  })

  assert.deepEqual(updates, [
    { status: 'running', text: 'first\nsecond' },
    { status: 'succeeded', text: 'first\nsecond' },
  ])
  assert.equal(result.task.status, 'succeeded')
})

test('task watcher retries repeated transport failures with bounded warning and later recovers', async () => {
  const running = task('task-a', 'running', '2026-08-09T10:00:00.000Z')
  const settled = task('task-a', 'paused', running.queuedAt)
  let getCalls = 0
  let warnings = 0
  const delays = []

  const result = await watchTaskWithRecovery({
    initialTask: running,
    async getTask() {
      getCalls += 1
      if (getCalls <= 3) throw new Error('offline')
      return settled
    },
    async listTasks() { throw new Error('also offline') },
    onRepeatedError: () => { warnings += 1 },
    sleep: async (delay) => { delays.push(delay) },
    pollIntervalMs: 100,
    maximumRetryDelayMs: 250,
  })

  assert.equal(result.task.status, 'paused')
  assert.equal(warnings, 1)
  assert.deepEqual(delays, [100, 200, 250, 250])
})

test('task watcher drops direct and recovery responses that finish after cancellation', async () => {
  const running = task('task-a', 'running', '2026-08-09T10:00:00.000Z')
  const settled = task('task-a', 'succeeded', running.queuedAt)
  for (const recover of [false, true]) {
    let cancelled = false
    let release
    let started
    const responseStarted = new Promise((resolve) => { started = resolve })
    const response = new Promise((resolve) => { release = resolve })
    const updates = []
    const watching = watchTaskWithRecovery({
      initialTask: running,
      getTask: async () => {
        if (recover) throw new Error('poll failed')
        started()
        return response
      },
      listTasks: async () => {
        started()
        return response
      },
      onTask: (value) => updates.push(value),
      isCancelled: () => cancelled,
      sleep: async () => {},
    })
    await responseStarted
    cancelled = true
    release(recover ? { tasks: [settled] } : settled)
    const result = await watching
    assert.equal(result.reason, 'cancelled')
    assert.equal(result.task, running)
    assert.deepEqual(updates, [])
  }
})

test('task watcher propagates observer failures without retrying transport recovery', async () => {
  const running = task('task-a', 'running', '2026-08-09T10:00:00.000Z')
  const observerFailure = new Error('observer failed')
  let listCalls = 0
  await assert.rejects(() => watchTaskWithRecovery({
    initialTask: running,
    getTask: async () => task('task-a', 'succeeded', running.queuedAt),
    listTasks: async () => { listCalls += 1; return { tasks: [] } },
    onTask: () => { throw observerFailure },
    sleep: async () => {},
  }), (error) => error === observerFailure)
  assert.equal(listCalls, 0)
})
