import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { transformWithOxc } from 'vite';

const dataModule = source => `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
const source = await readFile(new URL('../src/ui/features/workbench/use-screenplay-pipeline-actions.ts', import.meta.url), 'utf8');
const model = await readFile(new URL('../src/ui/features/workbench/screenplay-pipeline-model.ts', import.meta.url), 'utf8');
const compiledModel = (await transformWithOxc(model, 'screenplay-pipeline-model.ts')).code;
const descriptors = new URL('../src/shared/pipeline-stage-descriptors.mjs', import.meta.url).href;
const calls = [];
const adapter = new Proxy({}, { get: (_, method) => async () => { calls.push(method); return { run: {}, mergeBlocks: [{ status: 'committed' }] }; } });
const adapterKey = `pipelineStopTest${crypto.randomUUID().replaceAll('-', '')}`;
globalThis[adapterKey] = adapter;
const compiled = (await transformWithOxc(source, 'use-screenplay-pipeline-actions.ts')).code.replace(/^import[\s\S]*?from\s+"([^"]+)"\s*;?/gm, (statement, path) => {
 if (path.endsWith('workbench-adapters')) return `const controlAdapter = globalThis.${adapterKey};\n`;
 if (path.endsWith('workbench-utils')) return 'const safeMessage = (error, fallback) => error?.message || fallback;\n';
 if (path.endsWith('screenplay-pipeline-model')) return statement.replace(path, dataModule(compiledModel));
 if (path.endsWith('pipeline-stage-descriptors.mjs')) return statement.replace(path, descriptors);
 throw new Error(`Unexpected dependency ${path}`);
});
const { useScreenplayPipelineActions } = await import(dataModule(compiled));
delete globalThis[adapterKey];
const committed = { mergeBlocks: [{ status: 'committed' }] };
const controller = overrides => ({
 projectId: 'p', notify: () => {}, onProjectRefresh: async () => {}, status: null, review: null,
 setStatus: () => {}, setLoading: () => {}, scheduling: false, setScheduling: () => {}, setStageBusy: () => {}, reviewApproved: false,
 stageComplete: id => id === 'split', selectionRequest: () => ({}), selectionIsCurrent: () => true,
 refreshStatus: async () => committed, loadReview: async () => ({ unresolvedCases: [] }), cases: [], mergeBlocks: [], lifecycle: 'prepared',
 openProductionWorkbench: () => calls.push('workbench'), ...overrides,
});

test('extraction completion and resumed extraction stop at the workbench even without review cases', async () => {
 calls.length = 0;
 await useScreenplayPipelineActions(controller()).runPipeline();
 assert.deepEqual(calls, ['startScreenplayPipeline', 'scheduleScreenplayPipeline', 'workbench']);
 calls.length = 0;
 await useScreenplayPipelineActions(controller({ lifecycle: 'paused' })).continuePipeline();
 assert.deepEqual(calls, ['continueScreenplayPipeline', 'scheduleScreenplayPipeline', 'workbench']);
});

test('a settled cancelled run restarts from scratch before scheduling', async () => {
 calls.length = 0;
 await useScreenplayPipelineActions(controller({
  status: { run: { lifecycle: 'cancelled', cancellationPending: false }, phase: 'frozen', episodes: [] },
  lifecycle: 'cancelled',
  stageComplete: () => false,
 })).runPipeline();
 assert.deepEqual(calls, ['restartScreenplayPipeline', 'scheduleScreenplayPipeline']);
 calls.length = 0;
 await useScreenplayPipelineActions(controller({
  status: { run: { lifecycle: 'cancelled', cancellationPending: false }, phase: 'frozen',
   episodes: [{ episodeIndex: 1 }], assetDirectory: { committedEpisodes: 1 } },
  lifecycle: 'cancelled', review: { unresolvedCases: [] }, stageComplete: () => true,
 })).runPipeline();
 assert.deepEqual(calls, ['restartScreenplayPipeline', 'scheduleScreenplayPipeline']);
});

test('starting an incomplete analysis does not report a blocking workbench warning', async () => {
 calls.length = 0;
 const notices = [];
 await useScreenplayPipelineActions(controller({
  notify: message => notices.push(message),
  refreshStatus: async () => ({ episodes: [{ episodeIndex: 1 }], assetDirectory: null }),
  stageComplete: () => false,
 })).runPipeline();
 assert.deepEqual(calls, ['startScreenplayPipeline', 'scheduleScreenplayPipeline']);
 assert.deepEqual(notices, []);
});

test('review, no-ambiguity, already approved and already merged entry points cannot start delivery', async () => {
 for (const state of [{ review: { unresolvedCases: [] } }, { review: { unresolvedCases: [{}] }, cases: [{}] }, { status: committed }, { reviewApproved: true }, { stageComplete: id => ['split','analysis'].includes(id) }]) {
  for (const action of ['runPipeline', 'startOrContinue', 'continuePipeline']) {
   calls.length = 0;
   await useScreenplayPipelineActions(controller(state))[action]();
   assert.deepEqual(calls, ['workbench'], `${action} must require explicit workbench generation`);
  }
 }
 for (const stage of ['world-overview', 'asset-visual-specs', 'excel']) {
  calls.length = 0;
  await useScreenplayPipelineActions(controller({ reviewApproved: true })).activateStage(stage);
  assert.deepEqual(calls, ['workbench']);
 }
});

test('pause cancel and recovery retain their old operations without authorizing a new generation', async () => {
 for (const [action, method] of [['pause','pauseScreenplayPipeline'],['cancel','cancelScreenplayPipeline'],['recover','recoverScreenplayPipeline']]) {
  calls.length = 0;
  await useScreenplayPipelineActions(controller())[action]();
  assert.deepEqual(calls, [method]);
 }
 calls.length = 0;
 await useScreenplayPipelineActions(controller({ stageComplete: id => id === 'excel', lifecycle: 'running', completionRecoveryRequired: true })).startOrContinue();
 assert.deepEqual(calls, ['generateScreenplayExcel'], 'only recover an already committed legacy Excel transaction');
 calls.length = 0;
 await useScreenplayPipelineActions(controller({ selectionIsCurrent: () => false })).runPipeline();
 assert.deepEqual(calls, ['startScreenplayPipeline'], 'a stale project cannot open or advance another workbench');
});

test('modern publication states cannot resume legacy Excel delivery through monitor controls', async () => {
 for (const state of ['idle', 'publishing', 'failed', 'published']) {
  for (const action of ['startOrContinue', 'recover']) {
   calls.length = 0;
   await useScreenplayPipelineActions(controller({ productionPublication: { state },
    publicationFinished: state === 'published', completionRecoveryRequired: false,
    stageComplete: id => id === 'excel', lifecycle: 'completed' }))[action]();
   assert.deepEqual(calls, ['workbench'], `${state}: ${action} must use explicit workbench publication`);
  }
 }
});

test('background review hydration and the legacy confirmation handler have no seal or publish side effect', async () => {
 const controllerSource = await readFile(new URL('../src/ui/features/workbench/use-screenplay-pipeline-controller.ts', import.meta.url), 'utf8');
 assert.doesNotMatch(controllerSource, /sealScreenplayReview|finishScreenplayPipeline|generateScreenplay/);
 assert.match(controllerSource, /const approveReview[\s\S]*openProductionWorkbench\(\)/);
 assert.match(controllerSource, /if \(next\) openProductionWorkbench\(\)/);
 assert.doesNotMatch(source, /finishScreenplayPipeline|sealReviewResult|generateScreenplayProductionNotes|generateScreenplayWorldOverview/);
});

test('split and extraction cards invoke their current stage operations; later cards enter review only', async () => {
 calls.length = 0;
 await useScreenplayPipelineActions(controller({ stageComplete: () => false })).activateStage('split');
 assert.deepEqual(calls, ['startScreenplayPipeline']);
 calls.length = 0;
 await useScreenplayPipelineActions(controller()).activateStage('analysis');
 assert.deepEqual(calls, ['startScreenplayPipeline', 'scheduleScreenplayPipeline', 'workbench']);
 calls.length = 0;
 await useScreenplayPipelineActions(controller({ stageComplete: () => false })).activateStage('analysis');
 assert.deepEqual(calls, [], 'extraction requires the completed split');
 for (const stage of ['world-overview', 'asset-visual-specs', 'excel']) {
  calls.length = 0;
  await useScreenplayPipelineActions(controller()).activateStage(stage);
  assert.deepEqual(calls, ['workbench']);
 }
});

test('explicit retry action resumes once and still stops at the workbench without a second confirmation', async (t) => {
 const priorWindow = globalThis.window;
 t.after(() => { if (priorWindow === undefined) delete globalThis.window; else globalThis.window = priorWindow; });
 const blocked = controller({ mergeBlocks: [{ blockId: 'block-001', status: 'blocked', canRetry: true, attemptRevision: 'a'.repeat(64) }] });
 let confirmations = 0;
 globalThis.window = { confirm: () => { confirmations++; return false; } };
 calls.length = 0;
 await useScreenplayPipelineActions(blocked).activateStage('analysis');
 assert.deepEqual(calls, ['retryScreenplayMerge', 'startScreenplayPipeline', 'scheduleScreenplayPipeline', 'workbench']);
 assert.equal(confirmations, 0);
});
