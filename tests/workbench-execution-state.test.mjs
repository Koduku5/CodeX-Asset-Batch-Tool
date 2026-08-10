import assert from 'node:assert/strict'
import test from 'node:test'

import { deriveWorkbenchExecutionState } from '../src/ui/services/workbench-execution-state.mjs'

const snapshot = ({ phase = 'generation', state = 'active', activeStage = phase, taskId = 'asset-1' } = {}) => ({
  pipeline: {
    phase,
    state,
    stages: [
      { id: 'analysis', state: activeStage === 'analysis' ? 'active' : 'complete' },
      { id: 'generation', state: activeStage === 'generation' ? 'active' : 'waiting' },
    ],
    currentTask: state === 'active' ? {
      taskId,
      startedAt: taskId === 'asset-1' ? '2026-08-10T08:00:00.000Z' : '2026-08-10T08:01:00.000Z',
    } : null,
  },
})

test('active snapshot execution overrides a stale paused local task', () => {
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

test('any active snapshot stage is authoritative while only generation creates an external observation', () => {
  const state = deriveWorkbenchExecutionState({
    snapshot: snapshot({ phase: 'analysis', activeStage: 'analysis' }),
    localTaskBusy: false,
    localTaskActuallyRunning: false,
    localTaskStageId: null,
  })

  assert.equal(state.activePipelineStageId, 'analysis')
  assert.equal(state.pipelineActuallyRunning, true)
  assert.equal(state.projectBusy, true)
  assert.equal(state.generationObservation, null)
})

test('a known idle snapshot wins over stale active summary and falls back to local execution', () => {
  const state = deriveWorkbenchExecutionState({
    snapshot: snapshot({ phase: 'analysis', state: 'waiting', activeStage: null }),
    statusSummary: { phase: 'generation', state: 'active' },
    localTaskBusy: true,
    localTaskActuallyRunning: true,
    localTaskStageId: 'split',
  })

  assert.equal(state.snapshotPipelineActive, false)
  assert.equal(state.activePipelineStageId, 'split')
  assert.equal(state.pipelineActuallyRunning, true)
  assert.equal(state.projectBusy, true)
})

test('project summary supplies a conservative busy fallback before a snapshot arrives', () => {
  const state = deriveWorkbenchExecutionState({
    snapshot: null,
    statusSummary: { phase: 'generation', state: 'active' },
    localTaskBusy: false,
    localTaskActuallyRunning: false,
    localTaskStageId: null,
  })

  assert.equal(state.activePipelineStageId, 'generation')
  assert.equal(state.pipelineActuallyRunning, true)
  assert.equal(state.projectBusy, true)
  assert.equal(state.generationObservation, null)
})
