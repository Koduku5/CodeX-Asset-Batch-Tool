import assert from 'node:assert/strict'
import test from 'node:test'

import {
  checkpointStageTimingModel,
  materializeProjectStageTimings,
  reconcileStageTimingModel,
} from '../src/ui/services/stage-timing-model.mjs'

test('stage timing model keeps independent project segments running in the background', () => {
  let stagesByProject = { projectA: {}, projectB: {} }
  let segmentsByProject = {}

  ;({ stagesByProject, segmentsByProject } = reconcileStageTimingModel({
    stagesByProject,
    segmentsByProject,
    observations: [
      { projectId: 'projectA', taskId: 'task-a', stageId: 'analysis', startedAtMs: 1_000 },
      { projectId: 'projectB', taskId: 'task-b', stageId: 'excel', startedAtMs: 1_000 },
    ],
    nowMs: 1_000,
  }))

  ;({ stagesByProject, segmentsByProject } = checkpointStageTimingModel({
    stagesByProject,
    segmentsByProject,
    nowMs: 16_000,
  }))
  ;({ stagesByProject, segmentsByProject } = checkpointStageTimingModel({
    stagesByProject,
    segmentsByProject,
    nowMs: 31_000,
  }))

  assert.deepEqual(stagesByProject, {
    projectA: { analysis: 30 },
    projectB: { excel: 30 },
  })
})

test('stage timing model closes a boundary and starts the next stage without changing data format', () => {
  const initial = reconcileStageTimingModel({
    stagesByProject: { projectA: { split: 7 } },
    segmentsByProject: {},
    observations: [{ projectId: 'projectA', taskId: 'task-a', stageId: 'analysis', startedAtMs: 10_000 }],
    nowMs: 10_000,
  })
  const transitioned = reconcileStageTimingModel({
    stagesByProject: initial.stagesByProject,
    segmentsByProject: initial.segmentsByProject,
    observations: [{ projectId: 'projectA', taskId: 'task-a', stageId: 'world-overview', startedAtMs: 22_000 }],
    nowMs: 22_000,
  })
  const checkpoint = checkpointStageTimingModel({
    stagesByProject: transitioned.stagesByProject,
    segmentsByProject: transitioned.segmentsByProject,
    nowMs: 27_000,
  })

  assert.deepEqual(checkpoint.stagesByProject.projectA, {
    split: 7,
    analysis: 12,
    'world-overview': 5,
  })
})

test('stage timing model uses an authoritative task finish time instead of a late poll time', () => {
  const running = reconcileStageTimingModel({
    stagesByProject: { projectA: {} },
    segmentsByProject: {},
    observations: [{ projectId: 'projectA', taskId: 'task-a', stageId: 'analysis', startedAtMs: 1_000 }],
    nowMs: 1_000,
  })
  const settled = reconcileStageTimingModel({
    stagesByProject: running.stagesByProject,
    segmentsByProject: running.segmentsByProject,
    observations: [],
    endedAtByProject: { projectA: 5_000 },
    nowMs: 10_000,
  })

  assert.equal(settled.stagesByProject.projectA.analysis, 4)
})

test('materialized display includes time since the authoritative segment start before a checkpoint', () => {
  const running = reconcileStageTimingModel({
    stagesByProject: { projectA: { analysis: 3 } },
    segmentsByProject: {},
    observations: [{ projectId: 'projectA', taskId: 'task-a', stageId: 'analysis', startedAtMs: 2_000 }],
    nowMs: 7_000,
  })

  assert.deepEqual(materializeProjectStageTimings({
    stagesByProject: running.stagesByProject,
    segmentsByProject: running.segmentsByProject,
    projectId: 'projectA',
    nowMs: 7_000,
  }), { analysis: 8 })
})

test('repeated checkpoints retain sub-second remainder instead of losing time', () => {
  const running = reconcileStageTimingModel({
    stagesByProject: { projectA: {} },
    segmentsByProject: {},
    observations: [{ projectId: 'projectA', taskId: 'task-a', stageId: 'analysis', startedAtMs: 0 }],
    nowMs: 0,
  })
  const first = checkpointStageTimingModel({
    stagesByProject: running.stagesByProject,
    segmentsByProject: running.segmentsByProject,
    nowMs: 1_500,
  })
  const second = checkpointStageTimingModel({
    stagesByProject: first.stagesByProject,
    segmentsByProject: first.segmentsByProject,
    nowMs: 3_000,
  })

  assert.equal(second.stagesByProject.projectA.analysis, 3)
})
