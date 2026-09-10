import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { transformWithOxc } from 'vite';
import { deriveCurrentBatchPresentation, selectCurrentBatchPresentation } from '../src/ui/services/current-batch-presentation.mjs';

const source = await readFile(new URL('../src/ui/features/workbench/workbench-view-model.ts', import.meta.url), 'utf8');
const compiled = (await transformWithOxc(source, 'workbench-view-model.ts')).code.replace(/^import[\s\S]*?from\s+"([^"]+)"\s*;?/gm, (statement, dependency) => {
  if (dependency.endsWith('workbench-constants')) return 'const CURRENT_STAGE_LABELS = {}, PHASE_LABELS = {}, TASK_STAGE_BY_ACTION = {};';
  if (dependency.endsWith('workbench-utils')) return 'const percent = (done, total) => total ? done / total * 100 : 0;';
  if (dependency.startsWith('@/services/')) return statement.replace(dependency, new URL(`../src/ui/services/${dependency.split('/').at(-1)}`, import.meta.url).href);
  if (dependency.endsWith('pipeline-stage-descriptors.mjs')) return statement.replace(dependency, new URL('../src/shared/pipeline-stage-descriptors.mjs', import.meta.url).href);
  throw new Error(`Unexpected dependency ${dependency}`);
});
const { derivePipelinePresentation } = await import(`data:text/javascript;base64,${Buffer.from(compiled).toString('base64')}`);
const options = { snapshot: null, activeProject: { projectId: 'p' }, activeTask: null, builtinGenerationRun: null,
  pipelineActuallyRunning: false, activePipelineStageId: null, rawPipelinePhase: 'analysis', snapshotAvailable: false, snapshotStale: true };

test('unread project state cannot invent an unimported source or six unstarted stages', () => {
  const view = derivePipelinePresentation(options);
  assert.notEqual(view.screenplaySource, '尚未导入剧本');
  assert.ok(view.displayPipelineStages.every(stage => stage.statusLabel === '状态待同步'));
  assert.equal(view.showSummaryProgressPercent, false);
  assert.equal(view.startTaskAllowed, false);
});

test('temporary stale reads retain known source and completed stages', () => {
  const view = derivePipelinePresentation({ ...options, snapshotAvailable: true, snapshot: {
    screenplay: { count: 1, filename: '60集.docx' }, pipeline: { stages: [{ id: 'split', state: 'complete' }] },
  } });
  assert.equal(view.screenplaySource, '60集.docx');
  assert.equal(view.displayPipelineStages[0].state, 'complete');
  assert.equal(view.startTaskAllowed, false);
});

test('a selected project awaiting its initial state shows synchronization instead of batch configuration', () => {
  const generation = deriveCurrentBatchPresentation({ activeTask: null, run: null });
  const batch = selectCurrentBatchPresentation({ generation, screenplay: null, projectStatusPending: true });
  assert.equal(batch.label, '正在读取项目状态');
  assert.equal(batch.statusLabel, '同步中');
  assert.equal(selectCurrentBatchPresentation({ generation, screenplay: null }), generation);
  const screenplay = { source: 'screenplay-analysis', label: '正在提取第 23 集候选' };
  assert.equal(selectCurrentBatchPresentation({ generation, screenplay, projectStatusPending: true }), screenplay);
});
