import assert from 'node:assert/strict'
import test from 'node:test'

import { createLatestPendingWrite } from '../src/ui/services/latest-pending-write.mjs'

test('latest pending write keeps the in-flight snapshot and only the newest queued snapshot', async () => {
  let releaseFirst
  const firstWrite = new Promise((resolve) => { releaseFirst = resolve })
  const writes = []
  const persisted = []
  const coordinator = createLatestPendingWrite(async (snapshot) => {
    writes.push(snapshot.revision)
    if (snapshot.revision === 1) await firstWrite
    persisted.push(snapshot)
  })

  coordinator.enqueue({ revision: 1, value: 'first' })
  coordinator.enqueue({ revision: 2, value: 'superseded-a' })
  coordinator.enqueue({ revision: 3, value: 'superseded-b' })
  coordinator.enqueue({ revision: 4, value: 'latest' })

  assert.deepEqual(writes, [1])
  assert.equal(coordinator.isActive(), true)
  assert.equal(coordinator.hasPending(), true)
  releaseFirst()
  await coordinator.whenIdle()

  assert.deepEqual(writes, [1, 4])
  assert.deepEqual(persisted.at(-1), { revision: 4, value: 'latest' })
  assert.equal(coordinator.isActive(), false)
  assert.equal(coordinator.hasPending(), false)
})
