import assert from 'node:assert/strict'
import test from 'node:test'

import {
  deriveVisibleWorkbenchTask,
  deriveWorkbenchExecutionState,
} from '../src/ui/services/workbench-execution-state.mjs'

const snapshot = ({
  phase = 'generation',
  liveness = 'live',
  stageId = phase,
  taskId = 'asset-1',
  resumable = false,
} = {}) => ({
  pipeline: {
    phase,
    state: liveness === 'live' ? 'active' : liveness === 'unknown' ? 'warning' : 'waiting',
    execution: {
      liveness,
      resumable,
      owner: liveness === 'live' ? phase === 'generation' ? 'builtin-imagegen' : 'pipeline' : null,
      stageId: liveness === 'unknown' ? null : stageId,
      taskId: liveness === 'live' ? taskId : null,
      startedAt: liveness === 'live'
        ? taskId === 'asset-1' ? '2026-08-10T08:00:00.000Z' : '2026-08-10T08:01:00.000Z'
        : null,
    },
  },
})

test('live server execution overrides a stale paused local task', () => {
  const state = deriveWorkbenchExecutionState({
    snapshot: snapshot(),
    statusSummary: { phase: 'waiting-generation', state: 'waiting' },
    localTaskBusy: false,
    localTaskActuallyRunning: false,
    localTaskStageId: null,
  })

  assert.equal(state.snapshotPipelineActive, true)
  assert.equal(state.pipelineActuallyRunning, true)
  assert.equal(state.projectBusy, true)
  assert.equal(state.activePipelineStageId, 'generation')
  assert.deepEqual(state.generationObservation, {
    sessionId: 'snapshot:generation',
    stageId: 'generation',
    startedAt: '2026-08-10T08:00:00.000Z',
  })
})

test('generation observation keeps one stable session across asset changes', () => {
  const first = deriveWorkbenchExecutionState({ snapshot: snapshot(), localTaskBusy: false, localTaskActuallyRunning: false })
  const second = deriveWorkbenchExecutionState({ snapshot: snapshot({ taskId: 'asset-2' }), localTaskBusy: false, localTaskActuallyRunning: false })

  assert.equal(first.generationObservation.sessionId, second.generationObservation.sessionId)
  assert.notEqual(first.generationObservation.startedAt, second.generationObservation.startedAt)
})

test('live analysis supplies a stable stage timing observation across episode calls', () => {
  const first = deriveWorkbenchExecutionState({ snapshot: snapshot({ phase: 'analysis' }) });
  const next = deriveWorkbenchExecutionState({ snapshot: snapshot({ phase: 'analysis', taskId: 'episode-2' }) });
  assert.equal(first.generationObservation.stageId, 'analysis');
  assert.equal(first.generationObservation.sessionId, next.generationObservation.sessionId);
  assert.equal(first.pipelineActuallyRunning, true);
});

test('stopped resumable analysis progress does not stay busy', () => {
  const state = deriveWorkbenchExecutionState({
    snapshot: snapshot({ phase: 'analysis', liveness: 'stopped', stageId: 'analysis', resumable: true }),
    localTaskBusy: false,
    localTaskActuallyRunning: false,
    localTaskStageId: null,
  })

  assert.equal(state.snapshotPipelineActive, false)
  assert.equal(state.activePipelineStageId, null)
  assert.equal(state.pipelineActuallyRunning, false)
  assert.equal(state.projectBusy, false)
  assert.equal(state.generationObservation, null)
})

test('a live local analysis task remains busy while the server snapshot catches up', () => {
  const state = deriveWorkbenchExecutionState({
    snapshot: snapshot({ phase: 'analysis', liveness: 'stopped', stageId: 'analysis', resumable: true }),
    snapshotAvailable: true,
    snapshotStale: false,
    localTaskBusy: true,
    localTaskActuallyRunning: true,
    localTaskStageId: 'analysis',
  })

  assert.equal(state.activePipelineStageId, 'analysis')
  assert.equal(state.pipelineActuallyRunning, true)
  assert.equal(state.projectBusy, true)
})

test('a fresh live server stage wins over a local phase guess', () => {
  const state = deriveWorkbenchExecutionState({
    snapshot: snapshot({ phase: 'world-overview', stageId: 'world-overview' }),
    snapshotAvailable: true,
    snapshotStale: false,
    localTaskBusy: true,
    localTaskActuallyRunning: true,
    localTaskStageId: 'analysis',
  })

  assert.equal(state.activePipelineStageId, 'world-overview')
  assert.equal(state.snapshotPipelineActive, true)
})

test('a known stopped snapshot wins over an older active project summary', () => {
  const state = deriveWorkbenchExecutionState({
    snapshot: snapshot({ phase: 'analysis', liveness: 'stopped', stageId: null }),
    statusSummary: { phase: 'generation', state: 'active' },
    localTaskBusy: false,
    localTaskActuallyRunning: false,
    localTaskStageId: null,
  })

  assert.equal(state.snapshotPipelineActive, false)
  assert.equal(state.projectBusy, false)
})

test('project summary supplies a conservative live fallback before a snapshot arrives', () => {
  const state = deriveWorkbenchExecutionState({
    snapshot: null,
    statusSummary: { phase: 'analysis', state: 'active' },
    localTaskBusy: false,
    localTaskActuallyRunning: false,
    localTaskStageId: null,
  })

  assert.equal(state.activePipelineStageId, 'analysis')
  assert.equal(state.pipelineActuallyRunning, true)
  assert.equal(state.projectBusy, true)
})

test('unknown server liveness fails closed without pretending work is running', () => {
  const state = deriveWorkbenchExecutionState({
    snapshot: snapshot({ phase: 'analysis', liveness: 'unknown', stageId: null }),
    localTaskBusy: false,
    localTaskActuallyRunning: false,
    localTaskStageId: null,
  })

  assert.equal(state.activePipelineStageId, null)
  assert.equal(state.pipelineActuallyRunning, false)
  assert.equal(state.projectBusy, true)
})

test('a live maintenance operation keeps the project busy without activating a pipeline stage', () => {
  const state = deriveWorkbenchExecutionState({
    snapshot: snapshot({ phase: 'operation', stageId: null }),
    localTaskBusy: false,
    localTaskActuallyRunning: false,
    localTaskStageId: null,
  })

  assert.equal(state.snapshotPipelineActive, true)
  assert.equal(state.activePipelineStageId, null)
  assert.equal(state.pipelineActuallyRunning, false)
  assert.equal(state.projectBusy, true)
  assert.equal(state.generationObservation, null)
})

test('a retained snapshot fails closed while polling is stale', () => {
  const state = deriveWorkbenchExecutionState({
    snapshot: snapshot({ phase: 'analysis', liveness: 'stopped', stageId: null }),
    snapshotAvailable: true,
    snapshotStale: true,
    statusSummary: { phase: 'analysis', state: 'waiting' },
    localTaskBusy: false,
    localTaskActuallyRunning: false,
    localTaskStageId: null,
  })

  assert.equal(state.snapshotPipelineActive, false)
  assert.equal(state.pipelineActuallyRunning, false)
  assert.equal(state.activePipelineStageId, null)
  assert.equal(state.projectBusy, true)
})

test('external registration hides only failed tasks that started before the new source was registered', () => {
  const registeredSnapshot = {
    pipeline: {
      externalAssetRegistration: {
        filename: '最终制作资产表.xlsx',
        registeredAt: '2026-08-21T02:00:00.000Z',
        assetCount: 415,
        pendingConfiguration: true,
      },
    },
  }
  const staleFailure = {
    taskId: 'old-excel-task',
    status: 'failed',
    startedAt: '2026-08-21T01:59:00.000Z',
  }
  const newFailure = {
    taskId: 'new-classification-task',
    status: 'failed',
    startedAt: '2026-08-21T02:01:00.000Z',
  }
  const activeTask = {
    taskId: 'new-running-task',
    status: 'running',
    startedAt: '2026-08-21T01:59:00.000Z',
  }

  assert.equal(deriveVisibleWorkbenchTask({ snapshot: registeredSnapshot, activeTask: staleFailure }), null)
  assert.equal(deriveVisibleWorkbenchTask({ snapshot: registeredSnapshot, activeTask: newFailure }), newFailure)
  assert.equal(deriveVisibleWorkbenchTask({ snapshot: registeredSnapshot, activeTask }), activeTask)
})
