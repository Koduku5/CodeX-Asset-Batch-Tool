import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import { deriveCurrentBatchPresentation } from '../src/ui/services/current-batch-presentation.mjs';
import {
  deriveWorkbenchAssetCompletion,
  loadWorkbenchFormalAssetTargets,
  loadWorkbenchGallerySelection,
} from '../src/ui/services/workbench-asset-completion.mjs';
import {
  UPSTREAM_PIPELINE_ACTIONS,
  UPSTREAM_PIPELINE_STAGE_IDS,
  upstreamPipelineActionIsDisabled,
  upstreamPipelineStageIsDisabled,
} from '../src/ui/features/workbench/upstream-pipeline-gate.mjs';
import { UPSTREAM_PIPELINE_ACTIONS as SERVER_UPSTREAM_PIPELINE_ACTIONS } from '../src/server/pipeline-task/upstream-pipeline-gate.mjs';
import { FORMAL_DOWNSTREAM_PIPELINE_ACTIONS } from '../src/server/pipeline-task/upstream-pipeline-gate.mjs';
import { PIPELINE_TASK_ACTIONS } from '../src/server/pipeline-task/action-specs.mjs';
import { deriveScreenplayRuntimeProjection } from '../src/ui/features/workbench/screenplay-task-control.mjs';

const readScreenplayPipelineSource = async (root) => (await Promise.all([
  'screenplay-pipeline-panel.tsx',
  'screenplay-pipeline-model.ts',
  'screenplay-pipeline-runtime.tsx',
  'screenplay-review-workspace.tsx',
  'use-screenplay-pipeline-actions.ts',
  'use-screenplay-pipeline-controller.ts',
  'use-screenplay-pipeline-presentation.ts',
].map((filename) => readFile(join(root, 'src/ui/features/workbench', filename), 'utf8')))).join('\n');

test('screenplay admission-open state stays idle between independently clickable stages', () => {
  const openIdle = deriveScreenplayRuntimeProjection({
    status: { run: { lifecycle: 'running', activeCalls: [] } }
  }).controls;
  assert.deepEqual(openIdle, {
    running: false,
    busy: false,
    canCancel: true,
    canContinue: false,
    canPause: true,
    canRecover: true,
    canStart: true,
    intent: 'resume'
  });

  const active = deriveScreenplayRuntimeProjection({
    status: { run: { lifecycle: 'running', activeCalls: [{ kind: 'world' }] } }
  }).controls;
  assert.equal(active.running, true);
  assert.equal(active.canPause, true);
  assert.equal(active.canStart, false);

  const completed = deriveScreenplayRuntimeProjection({
    status: { run: { lifecycle: 'completed', activeCalls: [] } }
  }).controls;
  assert.deepEqual(completed, {
    running: false,
    busy: false,
    canCancel: false,
    canContinue: false,
    canPause: false,
    canRecover: false,
    canStart: false,
    intent: 'resume'
  });
});

test('a settled cancelled screenplay run exposes a fresh-start action', () => {
  assert.deepEqual(deriveScreenplayRuntimeProjection({
    status: { run: { lifecycle: 'cancelled', cancellationPending: false, activeCalls: [] } }
  }).controls, {
    running: false,
    busy: false,
    canCancel: false,
    canContinue: false,
    canPause: false,
    canRecover: true,
    canStart: true,
    intent: 'restart'
  });
  assert.equal(deriveScreenplayRuntimeProjection({
    status: { run: { lifecycle: 'cancelled', cancellationPending: true, activeCalls: [] } }
  }).controls.canStart, false);
});

test('screenplay runtime projection is the shared lifecycle matrix for controls, routing and labels', () => {
  const episodes = [{ episodeIndex: 1 }];
  const cases = [
    { name: 'paused', status: { run: { lifecycle: 'paused', activeCalls: [] } }, label: '已暂停', continue: true, poll: false },
    { name: 'cancel settling', status: { run: { lifecycle: 'cancelled', cancellationPending: true, activeCalls: [] } }, label: '取消收尾中', continue: false, poll: true },
    { name: 'category retry', status: { run: { lifecycle: 'running', activeCalls: [] }, episodeExtractions: [{ status: 'waiting_retry' }] }, label: '处理中', retry: true, poll: false },
    { name: 'published', status: { run: { lifecycle: 'completed', activeCalls: [] }, productionPublication: { state: 'published', verified: true } }, label: '已锁定并导出', continue: false, poll: false },
  ];
  for (const fixture of cases) {
    const result = deriveScreenplayRuntimeProjection({ status: fixture.status });
    assert.equal(result.statusLabel, fixture.label, fixture.name);
    assert.equal(result.controls.canContinue, Boolean(fixture.continue), fixture.name);
    assert.equal(result.shouldPoll, fixture.poll, fixture.name);
    assert.equal(result.hasCategoryFailures, Boolean(fixture.retry), fixture.name);
  }
  const ready = deriveScreenplayRuntimeProjection({ status: { run: { lifecycle: 'running', activeCalls: [] }, episodes,
    assetDirectory: { committedEpisodes: 1 } }, reviewLoaded: true, reviewCount: 2 });
  assert.equal(ready.openWorkbench, true);
  assert.equal(ready.reviewReady, false);
  assert.equal(ready.controls.canStart, false);
  assert.equal(ready.statusLabel, '待审核 2');
});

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

test('asset completion counts only current-formal JSON identities and their current gallery images', () => {
  const completion = deriveWorkbenchAssetCompletion({
    assets: [
      { assetType: 'characters', assetId: 'CHAR-001', currentImageId: 'character-main' },
      { assetType: 'characters', assetId: 'CHAR-STALE', currentImageId: 'stale-main' },
      { assetType: 'extras', assetId: 'EXTRA-001', currentImageId: 'extra-main' },
      { assetType: 'external', assetId: 'external-1', currentImageId: 'unbound-external' },
      { assetType: 'props', assetId: 'PROP-001', currentImageId: null },
    ],
  }, [
    { assetType: 'characters', assetId: 'CHAR-001' },
    { assetType: 'characters', assetId: 'CHAR-002' },
    { assetType: 'creatures', assetId: 'CREATURE-001' },
    { assetType: 'extras', assetId: 'EXTRA-001' },
    { assetType: 'scenes', assetId: 'SCENE-001' },
    { assetType: 'props', assetId: 'PROP-001' },
  ]);

  assert.deepEqual(completion.categories.map(({ key, total, completed }) => ({ key, total, completed })), [
    { key: 'characters', total: 2, completed: 1 },
    { key: 'creatures', total: 1, completed: 0 },
    { key: 'extras', total: 1, completed: 1 },
    { key: 'scenes', total: 1, completed: 0 },
    { key: 'props', total: 1, completed: 0 },
  ]);
  assert.equal(completion.total, 6);
  assert.equal(completion.completed, 2);
  assert.equal(completion.percent, 33);
});

test('completion follows the full formal binding of an external image style', async () => {
  const state = await loadWorkbenchGallerySelection({ listStyles: async () => ({ projectId: 'p', styles: [{
    assetType: 'external', assetId: 'external-source', currentImageId: 'selected-image',
    currentFormalBinding: { assetType: 'characters', assetId: 'CHAR-001-EP1' },
  }] }) }, 'p');
  assert.equal(deriveWorkbenchAssetCompletion(state, [{ assetType: 'characters', assetId: 'CHAR-001-EP1' }]).completed, 1);
});

test('formal asset targets page the entire current-formal catalog', async () => {
  const offsets = [];
  const expectedGenerations = [];
  const generation = 'a'.repeat(64);
  const targets = await loadWorkbenchFormalAssetTargets({
    async listImportTargets({ offset, expectedGeneration }) {
      offsets.push(offset);
      expectedGenerations.push(expectedGeneration);
      return offset === 0
        ? {
            generation,
            catalogStatus: 'available',
            catalogSource: 'current-formal-assets',
            targets: [{ assetType: 'characters', assetId: 'CHAR-001' }],
            page: { nextOffset: 1 }
          }
        : {
            generation,
            catalogStatus: 'available',
            catalogSource: 'current-formal-assets',
            targets: [{ assetType: 'props', assetId: 'PROP-001' }],
            page: { nextOffset: null }
          };
    }
  }, 'project-a');

  assert.deepEqual(offsets, [0, 1]);
  assert.deepEqual(expectedGenerations, [null, generation]);
  assert.deepEqual(targets.map(({ assetType, assetId }) => ({ assetType, assetId })), [
    { assetType: 'characters', assetId: 'CHAR-001' },
    { assetType: 'props', assetId: 'PROP-001' }
  ]);
});

test('asset completion rejects stale projects and stays isolated from gallery browse pages', async () => {
  const root = process.cwd();
  const [app, hook] = await Promise.all([
    readFile(join(root, 'src/ui/features/workbench/workbench-app.tsx'), 'utf8'),
    readFile(join(root, 'src/ui/features/workbench/use-workbench-asset-completion.ts'), 'utf8'),
  ]);

  assert.match(hook, /loadWorkbenchFormalAssetTargets\(adapter, projectId\)/u);
  assert.match(hook, /deriveWorkbenchAssetCompletion\(galleryState, formalTargets\)/u);
  assert.match(hook, /if \(!gate\.current\.isCurrent\(token\)/u);
  assert.match(hook, /loadWorkbenchGallerySelection\(adapter, projectId\)/u);
  assert.doesNotMatch(hook, /adoptGalleryState|GalleryState/u);
  assert.doesNotMatch(app, /onGalleryStateChange|assetCompletion\.adoptGalleryState/u);
  assert.match(app, /onGalleryStateInvalidated=\{assetCompletion\.refresh\}/u);
  assert.match(app, /assetCompletion\.status === "error"[\s\S]*resolvedProjectId !== activeProjectId/u);
});

test('command center keeps three independent progress sources and lazy feature entry points', async () => {
  const root = process.cwd();
  const [app, dashboard, destinations, pipeline, sidebar, motionBoundary, viewModel, screenplayRuntime] = await Promise.all([
    readFile(join(root, 'src/ui/features/workbench/workbench-app.tsx'), 'utf8'),
    readFile(join(root, 'src/ui/features/workbench/workbench-asset-dashboard.tsx'), 'utf8'),
    readFile(join(root, 'src/ui/features/workbench/workbench-destination-surfaces.tsx'), 'utf8'),
    readFile(join(root, 'src/ui/features/workbench/workbench-pipeline-overview.tsx'), 'utf8'),
    readFile(join(root, 'src/ui/features/workbench/workbench-command-sidebar.tsx'), 'utf8'),
    readFile(join(root, 'src/ui/features/workbench/workbench-motion.tsx'), 'utf8'),
    readFile(join(root, 'src/ui/features/workbench/workbench-view-model.ts'), 'utf8'),
    readFile(join(root, 'src/ui/features/workbench/use-workbench-screenplay-runtime.ts'), 'utf8'),
  ]);

  assert.match(app, /useWorkbenchAssetCompletion/u);
  assert.match(screenplayRuntime, /deriveCurrentBatchPresentation/u);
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
  assert.match(sidebar, /监听[\s\S]*Prompt Studio[\s\S]*回收站/u);
  assert.doesNotMatch(sidebar, /id: "gallery"/u);
  assert.match(app, /command-asset-workspace-action[\s\S]*出图队列检查编辑[\s\S]*openDestination\("gallery"\)[\s\S]*图库/u);
  assert.match(motionBoundary, /LazyMotion strict features=\{domAnimation\}/u);
  assert.match(motionBoundary, /reduced \? "always" : "user"/u);
  assert.match(dashboard, /完成度暂不可用 · 显示上次数据/u);
  assert.match(dashboard, /已处理[\s\S]*determinateProgress\.done[\s\S]*determinateProgress\.total[\s\S]*batch\.completed[\s\S]*batch\.failed/u);
  assert.doesNotMatch(app, /domMax|from "motion\/react"/u);
  assert.doesNotMatch(app, /prompt-studio-stage fixed/u);
  assert.match(viewModel, /外部资产表：\$\{externalAssetFilename\.trim\(\)\}/u);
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

test('screenplay UI restores the six stage cards and routes them to the dedicated controller', async () => {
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
    screenplayRuntime,
  ] = await Promise.all([
    readFile(join(root, 'src/ui/features/workbench/workbench-app.tsx'), 'utf8'),
    readFile(join(root, 'src/ui/features/workbench/use-workbench-pipeline-actions.ts'), 'utf8'),
    readFile(join(root, 'src/ui/features/workbench/use-workbench-stage-card-actions.ts'), 'utf8'),
    readFile(join(root, 'src/ui/features/workbench/workbench-stage-card.tsx'), 'utf8'),
    readFile(join(root, 'src/ui/features/workbench/workbench-pipeline-overview.tsx'), 'utf8'),
    readFile(join(root, 'src/ui/features/workbench/workbench-command-sidebar.tsx'), 'utf8'),
    readFile(join(root, 'src/ui/features/workbench/use-workbench-projects.ts'), 'utf8'),
    readFile(join(root, 'src/ui/features/workbench/external-asset-workbook-registration.tsx'), 'utf8'),
    readFile(join(root, 'src/ui/features/workbench/use-workbench-screenplay-runtime.ts'), 'utf8'),
  ]);

  assert.doesNotMatch(stageCard, /experimentalDisabled|实验功能|upstreamPipelineStageIsDisabled/u);
  assert.match(stageCard, /disabled=\{!activeProjectAvailable \|\| interactionDisabled\}/u);
  assert.doesNotMatch(pipelineOverview, /upstreamStagesAvailable|尚未导入内部剧本/u);
  assert.match(pipelineOverview, /screenplayTaskControl/u);
  assert.match(pipelineOverview, /screenplayTaskControl\.canCancel/u);
  assert.doesNotMatch(pipelineActions, /实验功能 \/ 1\.3\.0 暂未开放/u);
  assert.doesNotMatch(stageActions, /实验功能 \/ 1\.3\.0 暂未开放/u);
  assert.match(sidebar, /type="file"[\s\S]*aria-label="导入剧本文件"[\s\S]*onChange=/u);
  assert.match(sidebar, /fileInputRef\.current\?\.click/u);
  assert.match(sidebar, /onImportScreenplay\(file\)/u);
  assert.doesNotMatch(sidebar, /实验功能，1\.3\.0 暂未开放|aria-disabled="true"/u);
  assert.match(app, /createProjectFromScreenplay/u);
  assert.match(app, /screenplayRuntime\.pipelineRef/u);
  assert.match(app, /stageOpensProductionWorkbench\(stage\)\) setQueueWorkbenchOpen\(true\)[\s\S]*else screenplayRuntime\.activateStage\(stage\)/u);
  assert.match(app, /screenplayRuntime\.pipelineRef\.current\?\.cancel\(\)/u);
  assert.doesNotMatch(app, /upstreamStagesAvailable/u);
  assert.match(app, /<ScreenplayPipelinePanel[\s\S]*headless/u);
  assert.match(app, /batch=\{screenplayRuntime\.displayedBatch\}/u);
  assert.match(screenplayRuntime, /selectCurrentBatchPresentation\(\{ generation: currentBatch, screenplay: progress \}\)/u);
  assert.match(screenplayRuntime, /controlsActive = available && currentBatch\.phase === "idle"/u);
  assert.match(app, /screenplayTaskControl: screenplayRuntime\.controlsActive \?/u);
  assert.doesNotMatch(app, /deliveryComplete=/u);
  assert.doesNotMatch(app, /!\(snapshot\?\.screenplay[\s\S]{0,180}<WorkbenchPipelineOverview/u);
  assert.match(app, /!upstreamPipelineActionIsDisabled\(startTaskAction\)/u);
  assert.match(projects, /controlAdapter\.createProjectFromScreenplay/u);
  assert.doesNotMatch(projects, /uploadScreenplay|deleteProject\(\{ projectId: created/u);

  assert.match(workbookRegistration, /createExternalAssetRegistrationTargetGuard\(\{[\s\S]*readSelectionIntent: readProjectSelectionIntent/u);
  assert.match(workbookRegistration, /executeExternalAssetWorkbookRegistration\(\{[\s\S]*registerWorkbook:[\s\S]*refreshProject,[\s\S]*onRegistered,[\s\S]*isProjectCurrent: registrationTargetIsCurrent/u);
  assert.match(projects, /const intent = \+\+selectionIntent\.current[\s\S]*readProjectSelectionIntent[\s\S]*selectionIntent\.current/u);
  assert.match(stageActions, /onRegistered: openProductionWorkbench/u);
});

test('screenplay pipeline controller keeps the six cards intact and opens review from a floating notice', async () => {
  const root = process.cwd();
  const [source, styles] = await Promise.all([
    readScreenplayPipelineSource(root),
    readFile(join(root, 'src/ui/styles/globals.css'), 'utf8'),
  ]);

  assert.match(source, /startScreenplayPipeline/u);
  assert.match(source, /scheduleScreenplayPipeline/u);
  assert.match(source, /cancelScreenplayPipeline/u);
  assert.match(source, /applyScreenplayReviewCommand/u);
  assert.match(source, /undoScreenplayReview/u);
  assert.doesNotMatch(source, /sealScreenplayReview/u);
  assert.doesNotMatch(source, /generateScreenplayWorldOverview/u);
  assert.doesNotMatch(source, /generateScreenplayProductionNotes/u);
  assert.doesNotMatch(source, /generateScreenplayExcel/u);
  assert.doesNotMatch(source, /finishScreenplayPipeline/u);
  assert.match(source, /type: "confirm"/u);
  assert.match(source, /type: "delete"/u);
  assert.match(source, /type: "rename"/u);
  assert.match(source, /type: "change_category"/u);
  assert.doesNotMatch(source, /type: "select_appearance"|选择最终外观设定/u);
  assert.match(source, /deriveScreenplayRuntimeProjection/u);
  assert.match(source, /onTaskControlChange\?\.\(taskControl\)/u);
  assert.match(source, /onClick=\{\(\) => void pause\(\)\} disabled=\{!taskControl\.canPause\}/u);
  assert.match(source, /disabled=\{!taskControl\.canCancel\}/u);
  assert.match(source, /forwardRef<\s*ScreenplayPipelineHandle/u);
  assert.match(source, /useImperativeHandle/u);
  assert.match(source, /activateStage: actions\.activateStage[\s\S]*cancel: actions\.cancel[\s\S]*pause: actions\.pause[\s\S]*startOrContinue: actions\.startOrContinue/u);
  assert.match(source, /activateStage/u);
  assert.match(source, /screenplay-pipeline-runtime/u);
  assert.match(source, /if \(headless\) return \(/u);
  assert.match(source, /onProgressChange/u);
  assert.match(source, /等待人工审核/u);
  assert.match(source, /fixed top-4 left-1\/2/u);
  assert.match(source, /<Dialog open=\{reviewDialogOpen \|\| stageOpen\}/u);
  assert.match(source, /审核阶段资产与来源/u);
  assert.doesNotMatch(source, /人工审核正式资产|正式资产需要人工审核|正式资产待确认/u);
  assert.match(source, /cancelScreenplayPipeline/u);
  assert.doesNotMatch(source, /pause-for-cancel/u);
  assert.match(source, /const selectionRevision = React\.useRef\(0\)/u);
  assert.match(source, /selectedProjectId\.current = projectId/u);
  assert.match(source, /selectionIsCurrent\(request\)/u);
  assert.match(source, /runtimeProjection\.shouldPoll/u);
  assert.doesNotMatch(source, /deriveScreenplayDeliveryStatus|readyForWorkbench/u);
  assert.match(source, /if \(productionPublication\) return stopAtWorkbench\(\)/u);
  assert.match(styles, /\.screenplay-pipeline \{[\s\S]*radial-gradient/u);
  assert.match(styles, /\.screenplay-control-button\.is-primary/u);
  assert.match(source, /确认人工审核结果/u);
  assert.doesNotMatch(source, /生成世界观、制作说明与最终 Excel/u);
  assert.doesNotMatch(source, /startTask|\/tasks|Prompt Studio|图库/u);
});
