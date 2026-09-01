import assert from 'node:assert/strict';
import test from 'node:test';

import { deriveStageTaskDecision, STAGE_ACTION_BY_ID } from '../src/server/pipeline-task/stage-actions.mjs';
import {
  PIPELINE_STAGE_DESCRIPTORS,
  PIPELINE_STAGE_ACTION_BY_ID as SHARED_STAGE_ACTION_BY_ID,
  PIPELINE_STAGE_ID_BY_TASK_ACTION
} from '../src/shared/pipeline-stage-descriptors.mjs';

test('one shared descriptor owns stage order, labels, actions and prerequisites', () => {
  assert.deepEqual(PIPELINE_STAGE_DESCRIPTORS.map(({ id }) => id), [
    'split', 'analysis', 'world-overview', 'asset-visual-specs', 'excel', 'generation'
  ]);
  assert.deepEqual(PIPELINE_STAGE_DESCRIPTORS.map(({ label }) => label), [
    '剧本切分', '分析与消解', '世界观总览', '资产设定', 'Excel 制表', '资产出图'
  ]);
  assert.deepEqual(
    PIPELINE_STAGE_DESCRIPTORS.find(({ id }) => id === 'asset-visual-specs').prerequisiteIds,
    ['split', 'analysis', 'world-overview']
  );
  assert.deepEqual(STAGE_ACTION_BY_ID, SHARED_STAGE_ACTION_BY_ID);
  assert.equal(PIPELINE_STAGE_ID_BY_TASK_ACTION['build-builtin-queue'], 'generation');
  assert.equal(PIPELINE_STAGE_ID_BY_TASK_ACTION['classify-prompt-branches'], 'generation');
});

const snapshot = ({ states, pending = 0, screenplayCount = 1 } = {}) => ({
  screenplay: { known: true, count: screenplayCount },
  pending: { known: true, count: pending },
  pipeline: {
    stages: ['split', 'analysis', 'world-overview', 'asset-visual-specs', 'excel'].map((id) => ({
      id,
      state: states?.[id] ?? 'idle'
    }))
  }
});

test('stage cards are authorized only after their direct predecessor is complete', () => {
  assert.deepEqual(
    deriveStageTaskDecision({
      action: STAGE_ACTION_BY_ID.analysis,
      snapshot: snapshot({ states: { split: 'complete' } })
    }),
    { canStart: true, code: null, message: null }
  );
  assert.deepEqual(
    deriveStageTaskDecision({
      action: STAGE_ACTION_BY_ID.analysis,
      snapshot: snapshot()
    }),
    { canStart: false, code: 'PIPELINE_STAGE_PREREQUISITE', message: '请先完成流水线前一步步骤' }
  );
});

test('stage cards block already completed stages and pending asset confirmations', () => {
  assert.equal(
    deriveStageTaskDecision({
      action: STAGE_ACTION_BY_ID.split,
      snapshot: snapshot({ states: { split: 'complete' } })
    }).message,
    '当前流程已完成'
  );
  assert.equal(
    deriveStageTaskDecision({
      action: STAGE_ACTION_BY_ID['asset-visual-specs'],
      snapshot: snapshot({
        pending: 1,
        states: { split: 'complete', analysis: 'complete', 'world-overview': 'complete' }
      })
    }).code,
    'PENDING_ASSET_CONFIRMATIONS'
  );
});

test('a resumable active stage is allowed after the previous execution has released its lease', () => {
  assert.deepEqual(
    deriveStageTaskDecision({
      action: STAGE_ACTION_BY_ID['asset-visual-specs'],
      snapshot: snapshot({
        states: {
          split: 'complete',
          analysis: 'complete',
          'world-overview': 'complete',
          'asset-visual-specs': 'active'
        }
      })
    }),
    { canStart: true, code: null, message: null }
  );
});
