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

test('task watcher reconciles one failed poll through listTasks and reaches the terminal task', async () => {
  const running = task('task-a', 'running', '2026-08-09T10:00:00.000Z')
  const settled = task('task-a', 'succeeded', running.queuedAt, { finishedAt: '2026-08-09T10:00:05.000Z' })
  let getCalls = 0
  let listCalls = 0
  const updates = []

  const result = await watchTaskWithRecovery({
    initialTask: running,
    async getTask() {
      getCalls += 1
      if (getCalls === 1) throw new Error('temporary poll outage')
      return settled
    },
    async listTasks() {
      listCalls += 1
      return { tasks: [running] }
    },
    onTask: (value) => updates.push(value.status),
    sleep: async () => {},
  })

  assert.equal(result.reason, 'settled')
  assert.equal(result.task.status, 'succeeded')
  assert.equal(listCalls, 1)
  assert.deepEqual(updates, ['running', 'succeeded'])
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
