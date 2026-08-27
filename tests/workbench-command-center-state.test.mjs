import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import { deriveCurrentBatchPresentation } from '../src/ui/services/current-batch-presentation.mjs';
import { deriveWorkbenchAssetCompletion } from '../src/ui/services/workbench-asset-completion.mjs';
import {
  UPSTREAM_PIPELINE_ACTIONS,
  UPSTREAM_PIPELINE_STAGE_IDS,
  upstreamPipelineActionIsDisabled,
  upstreamPipelineStageIsDisabled,
} from '../src/ui/features/workbench/upstream-pipeline-gate.mjs';
import { UPSTREAM_PIPELINE_ACTIONS as SERVER_UPSTREAM_PIPELINE_ACTIONS } from '../src/server/pipeline-task/upstream-pipeline-gate.mjs';
import { FORMAL_DOWNSTREAM_PIPELINE_ACTIONS } from '../src/server/pipeline-task/upstream-pipeline-gate.mjs';
import { PIPELINE_TASK_ACTIONS } from '../src/server/pipeline-task/action-specs.mjs';

test('1.3.0 exposes disabled experiments and only the queue builder as a generic downstream action', () => {
  assert.deepEqual([...UPSTREAM_PIPELINE_STAGE_IDS], [
    'split',
    'analysis',
    'world-overview',
    'asset-visual-specs',
    'excel',
  ]);
  assert.deepEqual([...UPSTREAM_PIPELINE_ACTIONS], [
    'environment-check',
    'split',
    'run-split-stage',
    'analyze-screenplay',
    'run-analysis-stage',
    'build-world-overview',
    'run-world-overview-stage',
    'complete-asset-visual-specs',
    'finalize-after-confirmation',
    'run-asset-visual-specs-stage',
    'validate-and-build-workbook',
    'build-scoped-workbook',
    'run-excel-stage',
    'run-full-pipeline',
  ]);
  assert.deepEqual(
    [...UPSTREAM_PIPELINE_ACTIONS].sort(),
    [...SERVER_UPSTREAM_PIPELINE_ACTIONS].sort(),
    'renderer and sidecar must reject exactly the same upstream action set'
  );
  assert.deepEqual(
    PIPELINE_TASK_ACTIONS.filter((action) => !SERVER_UPSTREAM_PIPELINE_ACTIONS.includes(action)).sort(),
    [...FORMAL_DOWNSTREAM_PIPELINE_ACTIONS].sort(),
    'every task action outside the disabled upstream set must be an explicitly allowed formal action'
  );

  for (const stageId of UPSTREAM_PIPELINE_STAGE_IDS) {
    assert.equal(upstreamPipelineStageIsDisabled({ id: stageId }), true, stageId);
  }
  assert.equal(upstreamPipelineStageIsDisabled({ id: 'generation' }), false);
  for (const action of UPSTREAM_PIPELINE_ACTIONS) {
    assert.equal(upstreamPipelineActionIsDisabled(action), true, action);
  }
  assert.equal(upstreamPipelineActionIsDisabled('build-builtin-queue'), false);
  assert.equal(upstreamPipelineActionIsDisabled('classify-prompt-branches'), false);
  assert.equal(PIPELINE_TASK_ACTIONS.includes('classify-prompt-branches'), false);
});

test('current batch remains idle without inventing a percentage', () => {
  const display = deriveCurrentBatchPresentation({ activeTask: null, run: { phase: 'idle' } });
  assert.equal(display.phase, 'idle');
  assert.equal(display.progress.mode, 'none');
  assert.equal(display.message, '等待保存批次配置并开始任务');
});

test('current batch shows classification zero baseline and real item progress', () => {
  const base = {
    action: 'classify-prompt-branches',
    status: 'running',
    log: { text: '提示词分支判断准备完成（0/86）' },
  };
  const zero = deriveCurrentBatchPresentation({ activeTask: base, run: { phase: 'classifying' } });
  assert.deepEqual(zero.progress, { mode: 'determinate', done: 0, total: 86, percent: 0 });

  const live = deriveCurrentBatchPresentation({
    activeTask: { ...base, log: { text: '正在判断提示词分支（第 31/86 项）' } },
    run: { phase: 'classifying' },
  });
  assert.deepEqual(live.progress, { mode: 'determinate', done: 31, total: 86, percent: 36 });
  assert.equal(live.label, '判断提示词分支');
});

test('final queue construction and dispatch stay indeterminate without reliable counts', () => {
  const building = deriveCurrentBatchPresentation({
    activeTask: {
      action: 'classify-prompt-branches',
      status: 'running',
      log: { text: '正在判断提示词分支（第 86/86 项）\n最终出图队列已建立，正在执行分支匹配一致性校验' },
    },
    run: { phase: 'classifying', counts: { selected: 86, completed: 0, failed: 0 } },
  });
  assert.equal(building.label, '建立最终队列');
  assert.equal(building.progress.mode, 'indeterminate');

  const dispatch = deriveCurrentBatchPresentation({
    activeTask: null,
    run: { phase: 'dispatching', counts: { selected: 86, completed: 0, failed: 0 } },
  });
  assert.equal(dispatch.progress.mode, 'indeterminate');
  assert.equal(dispatch.label, '正在等待 Codex 项目调度会话接管');
});

test('generation progress counts completed and failed as handled while preserving failure state', () => {
  const generating = deriveCurrentBatchPresentation({
    activeTask: null,
    run: { phase: 'generating', message: '正在出图', counts: { selected: 86, completed: 50, failed: 11 } },
  });
  assert.deepEqual(generating.progress, { mode: 'determinate', done: 61, total: 86, percent: 71 });
  assert.equal(generating.completed, 50);
  assert.equal(generating.failed, 11);

  const attention = deriveCurrentBatchPresentation({
    activeTask: null,
    run: { phase: 'attention-required', message: '部分项目需要人工处理', counts: { selected: 86, completed: 50, failed: 11 } },
  });
  assert.equal(attention.state, 'failed');
  assert.deepEqual(attention.progress, generating.progress);

  const completed = deriveCurrentBatchPresentation({
    activeTask: null,
    run: { phase: 'completed', counts: { selected: 86, completed: 80, failed: 1 } },
  });
  assert.equal(completed.progress.percent, 100);
  assert.equal(completed.state, 'complete');
});

test('asset completion maps crowds to extras, ignores unbound external images and caps each category', () => {
  const completion = deriveWorkbenchAssetCompletion({
    assets: [
      { assetType: 'characters', currentImageId: 'character-main' },
      { assetType: 'characters', currentImageId: 'character-main-2' },
      { assetType: 'extras', currentImageId: 'extra-main' },
      { assetType: 'external', currentImageId: 'unbound-external' },
      { assetType: 'props', currentImageId: null },
    ],
  }, { characters: 1, creatures: 2, crowds: 3, scenes: 4, props: 5 });

  assert.deepEqual(completion.categories.map(({ key, total, completed }) => ({ key, total, completed })), [
    { key: 'characters', total: 1, completed: 1 },
    { key: 'creatures', total: 2, completed: 0 },
    { key: 'extras', total: 3, completed: 1 },
    { key: 'scenes', total: 4, completed: 0 },
    { key: 'props', total: 5, completed: 0 },
  ]);
  assert.equal(completion.total, 15);
  assert.equal(completion.completed, 2);
  assert.equal(completion.percent, 13);
});

test('asset completion refresh rejects stale projects and same-project reads superseded by gallery events', async () => {
  const root = process.cwd();
  const [app, hook] = await Promise.all([
    readFile(join(root, 'src/ui/features/workbench/workbench-app.tsx'), 'utf8'),
    readFile(join(root, 'src/ui/features/workbench/use-workbench-asset-completion.ts'), 'utf8'),
  ]);

  assert.match(hook, /current\.resolvedProjectId === projectId[\s\S]*deriveWorkbenchAssetCompletion\(null, totals\)/u);
  assert.match(hook, /if \(!gate\.current\.isCurrent\(token\)/u);
  assert.match(hook, /adoptGalleryState[\s\S]*gate\.current\.invalidate\(\)[\s\S]*setState/u);
  assert.match(app, /assetCompletion\.status === "error"[\s\S]*resolvedProjectId !== activeProjectId/u);
});

test('command center keeps three independent progress sources and lazy feature entry points', async () => {
  const root = process.cwd();
  const [app, dashboard, destinations, pipeline, sidebar, motionBoundary] = await Promise.all([
    readFile(join(root, 'src/ui/features/workbench/workbench-app.tsx'), 'utf8'),
    readFile(join(root, 'src/ui/features/workbench/workbench-asset-dashboard.tsx'), 'utf8'),
    readFile(join(root, 'src/ui/features/workbench/workbench-destination-surfaces.tsx'), 'utf8'),
    readFile(join(root, 'src/ui/features/workbench/workbench-pipeline-overview.tsx'), 'utf8'),
    readFile(join(root, 'src/ui/features/workbench/workbench-command-sidebar.tsx'), 'utf8'),
    readFile(join(root, 'src/ui/features/workbench/workbench-motion.tsx'), 'utf8'),
  ]);

  assert.match(app, /useWorkbenchAssetCompletion/u);
  assert.match(app, /deriveCurrentBatchPresentation/u);
  assert.match(app, /derivePipelinePresentation/u);
  assert.match(destinations, /initialSurface=\{destination === "trash" \? "trash" : "gallery"\}/u);
  assert.match(destinations, /onStateInvalidated=\{onGalleryStateInvalidated\}/u);
  assert.match(app, /destination === "monitor"[\s\S]*command-monitor-workspace/u);
  assert.match(destinations, /presentation="workspace"/u);
  assert.match(destinations, /destination === "prompt"[\s\S]*embedded/u);
  assert.match(app, /<WorkbenchGenerationDock[\s\S]*open=\{generationDockOpen\}/u);
  assert.match(app, /openGenerationDock: \(\) => setGenerationDockOpen\(true\)/u);
  assert.match(dashboard, /五类资产总量与已完成数量[\s\S]*对比/u);
  assert.match(dashboard, /当前批次进度/u);
  assert.doesNotMatch(dashboard, /开始出图/u);
  assert.match(pipeline, /grid-cols-6/u);
  assert.match(sidebar, /监听[\s\S]*Prompt Studio[\s\S]*图库[\s\S]*回收站/u);
  assert.match(motionBoundary, /LazyMotion strict features=\{domAnimation\}/u);
  assert.match(motionBoundary, /reduced \? "always" : "user"/u);
  assert.match(dashboard, /完成度暂不可用 · 显示上次数据/u);
  assert.match(dashboard, /已处理[\s\S]*determinateProgress\.done[\s\S]*determinateProgress\.total[\s\S]*batch\.completed[\s\S]*batch\.failed/u);
  assert.doesNotMatch(app, /domMax|from "motion\/react"/u);
  assert.doesNotMatch(app, /prompt-studio-stage fixed/u);
});

test('generation and workbook recovery entries point to the current command-center controls', async () => {
  const root = process.cwd();
  const [app, stageActions, workbookRegistration] = await Promise.all([
    readFile(join(root, 'src/ui/features/workbench/workbench-app.tsx'), 'utf8'),
    readFile(join(root, 'src/ui/features/workbench/use-workbench-stage-card-actions.ts'), 'utf8'),
    readFile(join(root, 'src/ui/features/workbench/external-asset-workbook-registration.tsx'), 'utf8'),
  ]);

  assert.match(app, /openGenerationDock: \(\) => setGenerationDockOpen\(true\)/u);
  assert.match(stageActions, /configure-generation[\s\S]*openGenerationDock\(\)/u);
  assert.match(workbookRegistration, /主监听页点击“导入”中的“外部资产表”/u);
  assert.doesNotMatch(workbookRegistration, /Excel 制表卡片的外部资产表入口/u);
});

test('disabled upstream UI has no adapter path and workbook registration uses the verified handoff operation', async () => {
  const root = process.cwd();
  const [
    app,
    pipelineActions,
    stageActions,
    stageCard,
    pipelineOverview,
    sidebar,
    projects,
    workbookRegistration,
  ] = await Promise.all([
    readFile(join(root, 'src/ui/features/workbench/workbench-app.tsx'), 'utf8'),
    readFile(join(root, 'src/ui/features/workbench/use-workbench-pipeline-actions.ts'), 'utf8'),
    readFile(join(root, 'src/ui/features/workbench/use-workbench-stage-card-actions.ts'), 'utf8'),
    readFile(join(root, 'src/ui/features/workbench/workbench-stage-card.tsx'), 'utf8'),
    readFile(join(root, 'src/ui/features/workbench/workbench-pipeline-overview.tsx'), 'utf8'),
    readFile(join(root, 'src/ui/features/workbench/workbench-command-sidebar.tsx'), 'utf8'),
    readFile(join(root, 'src/ui/features/workbench/use-workbench-projects.ts'), 'utf8'),
    readFile(join(root, 'src/ui/features/workbench/external-asset-workbook-registration.tsx'), 'utf8'),
  ]);

  assert.match(stageCard, /disabled=\{!activeProjectAvailable \|\| experimentalDisabled\}/u);
  assert.match(stageCard, /实验功能 · 1\.3\.0 暂未开放/u);
  assert.match(pipelineOverview, /const taskDisabled = taskRunning[\s\S]*: true/u);
  assert.match(pipelineOverview, /实验功能 \/ 1\.3\.0 暂未开放/u);
  assert.match(pipelineActions, /if \(upstreamPipelineActionIsDisabled\(action\)\)[\s\S]*return false[\s\S]*controlAdapter\.startTask/u);
  assert.match(stageActions, /if \(upstreamPipelineStageIsDisabled\(stage\)\)[\s\S]*return[\s\S]*runTask\(stage\.action\)/u);
  assert.match(sidebar, /type="file"[\s\S]*实验功能，1\.3\.0 暂未开放" disabled/u);
  assert.match(sidebar, /aria-label="导入剧本及新建，实验功能，1\.3\.0 暂未开放"[\s\S]*aria-disabled="true"/u);
  assert.match(sidebar, /const suppressDisabledImportEvent[\s\S]*preventDefault\(\)[\s\S]*stopPropagation\(\)/u);
  assert.match(sidebar, /onClick=\{suppressDisabledImportEvent\}[\s\S]*onDragOver=\{suppressDisabledImportEvent\}[\s\S]*onDrop=\{suppressDisabledImportEvent\}/u);
  assert.doesNotMatch(sidebar, /createFromScreenplay|fileInputRef\.current\?\.click/u);
  assert.doesNotMatch(app, /createFromScreenplay|createProjectFromScreenplay/u);
  assert.match(app, /!upstreamPipelineActionIsDisabled\(startTaskAction\)/u);
  assert.doesNotMatch(projects, /uploadScreenplay|deleteProject\(\{ projectId: created/u);

  assert.match(workbookRegistration, /createExternalAssetRegistrationTargetGuard\(\{[\s\S]*readSelectionIntent: readProjectSelectionIntent/u);
  assert.match(workbookRegistration, /executeExternalAssetWorkbookRegistration\(\{[\s\S]*registerWorkbook:[\s\S]*refreshProject,[\s\S]*onRegistered,[\s\S]*isProjectCurrent: registrationTargetIsCurrent/u);
  assert.match(projects, /const intent = \+\+selectionIntent\.current[\s\S]*readProjectSelectionIntent[\s\S]*selectionIntent\.current/u);
  assert.match(stageActions, /onRegistered: openGenerationDock/u);
});
