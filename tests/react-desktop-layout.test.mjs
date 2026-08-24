import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { createLatestRequestGate } from '../src/ui/services/latest-request-gate.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (filename) => readFile(path.join(root, filename), 'utf8');

const readUiFiles = async (relativeDirectory = 'src/ui') => {
  const directory = path.join(root, relativeDirectory);
  const entries = await readdir(directory, { withFileTypes: true });
  const sources = [];
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    const relativePath = path.join(relativeDirectory, entry.name);
    if (entry.isDirectory()) sources.push(...await readUiFiles(relativePath));
    else if (/\.tsx?$/u.test(entry.name)) sources.push({ relativePath, source: await read(relativePath) });
  }
  return sources;
};

const readUiSource = async () => (await readUiFiles()).map(({ source }) => source).join('\n');

const readWorkbenchSource = async () => (await Promise.all([
  read('src/ui/features/workbench/workbench-types.ts'),
  read('src/ui/features/workbench/workbench-adapters.ts'),
  read('src/ui/features/workbench/workbench-constants.ts'),
  read('src/ui/features/workbench/workbench-utils.ts'),
  read('src/ui/components/ui/feature-primitives.tsx'),
  read('src/ui/lib/app-types.ts'),
  read('src/ui/lib/asset-catalog.ts'),
  read('src/ui/features/workbench/workbench-app.tsx'),
  read('src/ui/features/workbench/workbench-shell.tsx'),
  read('src/ui/features/workbench/workbench-view-model.ts'),
  read('src/ui/features/workbench/use-workbench-codex.ts'),
  read('src/ui/features/workbench/use-workbench-projects.ts'),
  read('src/ui/features/workbench/use-workbench-pipeline-actions.ts'),
  read('src/ui/features/workbench/use-workbench-stage-timings.ts'),
  read('src/ui/features/workbench/use-workbench-tasks.ts'),
  read('src/ui/features/workbench/workbench-status-bar.tsx'),
  read('src/ui/features/workbench/workbench-project-actions.tsx'),
  read('src/ui/features/workbench/workbench-project-panel.tsx'),
  read('src/ui/features/workbench/workbench-pipeline-overview.tsx'),
  read('src/ui/features/workbench/workbench-stage-card.tsx'),
  read('src/ui/features/workbench/external-asset-workbook-registration.tsx'),
  read('src/ui/features/workbench/use-workbench-stage-card-actions.ts'),
  read('src/ui/features/workbench/workbench-project-summary.tsx'),
  read('src/ui/features/workbench/workbench-task-activity.tsx'),
  read('src/ui/features/workbench/workbench-project-dialogs.tsx')
])).join('\n');

const readWorkbenchAndStudioSource = async () => (await Promise.all([
  readWorkbenchSource(),
  read('src/ui/features/prompt-studio/prompt-studio-loader.tsx'),
  read('src/ui/features/prompt-studio/prompt-studio-drawer.tsx')
])).join('\n');

const readComponentSource = async (name) => {
  const marker = new RegExp(`^(?:export (?:default )?)?function ${name}\\(`, 'mu');
  for (const { source } of await readUiFiles()) {
    const start = source.search(marker);
    if (start < 0) continue;
    const tail = source.slice(start + 1);
    const next = tail.search(/^(?:export default )?function [A-Z][A-Za-z0-9_]*\(/mu);
    return next < 0 ? source.slice(start) : source.slice(start, start + 1 + next);
  }
  throw new Error(`UI component source not found: ${name}`);
};

test('React desktop shell preserves the production-first single-column layout', async () => {
  const app = await readWorkbenchSource();
  const appShell = await read('src/ui/features/workbench/workbench-app.tsx');
  const executionState = await read('src/ui/services/workbench-execution-state.mjs');
  const timingPersistence = await read('src/ui/services/stage-timing-persistence.mjs');

  for (const text of [
    '项目任务',
    '项目用时',
    '资产拆分概览',
    '拖入 TXT / Markdown / DOCX 剧本',
    '自动以剧本名新建独立项目',
    '开始任务',
    'BATCH GENERATION',
    '批量出图 · 打开 Prompt Studio'
  ]) assert.match(app, new RegExp(text, 'u'));

  assert.doesNotMatch(app, /lg:grid-cols-\[220px_minmax\(0,1fr\)_270px\]/u);
  assert.doesNotMatch(app, />流水线操作</u);
  assert.match(app, /if \(startTaskAction\) void runTask\(startTaskAction\)/u);
  assert.ok(app.indexOf('项目任务') < app.indexOf('拖入 TXT / Markdown / DOCX 剧本'));
  assert.ok(appShell.indexOf('<WorkbenchProjectPanel') < appShell.indexOf('<WorkbenchPipelineOverview'));
  assert.ok(appShell.indexOf('<WorkbenchPipelineOverview') < appShell.indexOf('<AssetOverview'));
  assert.match(app, /createProjectFromScreenplay/u);
  assert.match(app, /accept="\.txt,\.md,\.docx"/u);
  assert.match(app, /controlAdapter\.createProject/u);
  assert.match(app, /controlAdapter\.uploadScreenplay\(\{ projectId: created\.projectId/u);
  assert.match(app, /重命名当前项目/u);
  assert.match(app, /删除当前项目/u);
  assert.match(app, /永久删除该项目的独立目录/u);
  assert.match(app, /Codex SDK 授权状态检测/u);
  assert.ok(appShell.indexOf('<CodexStatusCard') < appShell.indexOf('{activeProject?.displayName ?? "选择一个项目"}'));
  assert.match(app, /sm:right-\[calc\(100%\+1rem\)\]/u);
  assert.match(app, /sm:absolute sm:top-1\/2/u);
  assert.match(app, /w-\[320px\]/u);
  assert.match(app, /CardContent className="space-y-2 px-2\.5 py-3/u);
  assert.doesNotMatch(app, /CardContent className="flex flex-wrap items-center gap-2 px-3 py-2"/u);
  assert.match(app, /授权 Codex SDK/u);
  assert.match(app, /codexStatusAdapter\.startLogin\(\)/u);
  assert.doesNotMatch(app, /window\.kaDesktopBridge\.authorizeCodex\(\)/u);
  assert.match(app, /后续启动将复用本机登录状态/u);
  assert.match(app, /pauseCurrentTask/u);
  assert.match(app, /className="flex shrink-0 flex-wrap gap-2 sm:self-end" aria-label="当前项目目录操作"/u);
  assert.match(app, /<header className="relative flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">/u);
  assert.match(app, /<Card className="gap-3 py-4 shadow-panel">/u);
  assert.match(app, /titleClassName="text-lg"/u);
  assert.match(app, /activeTaskActuallyRunning/u);
  assert.match(app, /materializeProjectStageTimings\([\s\S]*const projectElapsedSeconds = activeProjectId && loadedProjectIds\.current\.has\(activeProjectId\)[\s\S]*Object\.values\(projectStageElapsedSeconds \?\? \{\}\)\.reduce\(\(total, seconds\) => total \+ seconds, 0\)[\s\S]*: undefined/u);
  assert.doesNotMatch(app, /activeTaskStartedAtMs|activeTaskFinishedAtMs/u);
  assert.match(app, /stage\.id === activePipelineStageId[\s\S]*activeStageElapsedSeconds/u);
  assert.match(app, /stageElapsedSeconds[\s\S]*completedElapsedSeconds/u);
  assert.match(app, /controlAdapter\.getStageTimings/u);
  assert.match(app, /loadPromises[\s\S]*getProjectStageTimings[\s\S]*loadStageTimings\(projectId\)/u);
  assert.match(app, /from "@\/services\/stage-timing-persistence\.mjs"/u);
  assert.match(app, /createStageTimingSaveCoordinator\([\s\S]*CHECKPOINT_INTERVAL_MS/u);
  assert.match(timingPersistence, /const SAVE_RETRY_DELAYS_MS = \[0, 250, 1000\][\s\S]*export async function saveStageTimingsWithRetry[\s\S]*export function createStageTimingSaveCoordinator/u);
  assert.match(app, /reconcileStageTimingModel\([\s\S]*activeStageTimingsRef\.current = reconciled\.segmentsByProject/u);
  assert.match(app, /loadedProjectIds\.current\.has\(projectId\)[\s\S]*observations\.push/u);
  assert.match(app, /resumesAfterDesktopRestart/u);
  assert.match(app, /stage\.state === "complete" \? completedElapsedSeconds/u);
  assert.match(app, /\{isRunning \? "已运行" : "用时"\}/u);
  assert.doesNotMatch(app, /const progressLabel = stage\.progress/u);
  assert.doesNotMatch(app, /border-t border-border\/60/u);
  assert.match(app, /stage-running-spinner/u);
  assert.match(app, /aria-disabled=\{interactionDisabled \|\| undefined\}[\s\S]*if \(interactionDisabled\) return/u);
  assert.doesNotMatch(app, /disabled=\{!activeProjectAvailable \|\| interactionDisabled\}/u);
  assert.match(app, /pipelineActuallyRunning && activePipelineStageId === stage\.id[\s\S]*state: "active"/u);
  assert.match(app, /!pipelineActuallyRunning && stage\.state === "active"[\s\S]*state: "waiting"/u);
  assert.match(app, /pipelineActuallyRunning && \(currentPipelinePhase === "asset-visual-specs"/u);
  const taskActions = app.indexOf('aria-label="流水线任务操作"');
  assert.ok(app.indexOf('title="项目任务"') < taskActions && taskActions < app.indexOf('当前阶段：{currentStageLabel}'));
  assert.doesNotMatch(app, /formatDuration\(snapshot\?\.pipeline\?\.elapsedSeconds\)/u);
  assert.match(app, /pipelineControl = snapshot\?\.pipeline\?\.control[\s\S]*startTaskAction = typeof pipelineControl\?\.nextAction === "string"[\s\S]*startTaskAllowed = snapshotAvailable && !snapshotStale[\s\S]*pipelineControl\?\.canStart === true/u);
  assert.match(app, /activeProjectAvailable: Boolean\(activeProject\)/u);
  assert.match(app, /disabled=\{!activeProjectAvailable \|\| !startTaskAllowed \|\| projectBusy \|\| pendingAssetsReady \|\| startBusy\}/u);
  assert.match(app, /disabled=\{!pauseTaskAllowed \|\| busyAction === "pause-task"\}/u);
  assert.match(app, /pauseTaskId = activeTask\?\.status === "pausing"[\s\S]*serverPauseTaskId \?\? localPauseTaskId/u);
  assert.match(appShell, /useWorkbenchCodex\(\{ activeProjectHasRunningTask: projectBusy/u);
  assert.match(appShell, /projectBusy=\{projectBusy\}/u);
  assert.match(executionState, /execution\?\.liveness[\s\S]*activePipelineStageId[\s\S]*projectBusy/u);
  assert.match(executionState, /sessionId: 'snapshot:generation'/u);
  assert.match(app, /project\.statusSummary\?\.state === "active" \|\| ACTIVE_TASK_STATUSES/u);
  assert.match(app, /generationObservationKey[\s\S]*activeExecutionKey/u);
  assert.match(app, /taskId: observation\.sessionId[\s\S]*stageId: observation\.stageId/u);
  assert.match(app, /if \(!activeExecutionKey\) return/u);
  assert.match(app, /generationObservationEntries[\s\S]*dynamicProjectIds\.add\(projectId\)/u);
  assert.match(app, /暂停任务/u);
  assert.match(app, /pausing: "正在暂停"/u);
  assert.match(app, /暂停请求已发送，后台执行进程正在停止/u);
  assert.match(app, /开发者日志/u);
  assert.ok(app.indexOf('BATCH GENERATION') < app.indexOf('<span className="truncate text-xs font-semibold">开发者日志<\/span>'));
  assert.match(app, /aria-controls="active-task-log"/u);
  assert.match(app, /暂无任务日志，开始任务后将在这里显示。/u);
  assert.match(app, /taskLogOpen/u);
  assert.match(app, /aria-label="关闭错误提示"/u);
  assert.match(app, /从失败阶段恢复/u);
  assert.match(app, /保留当前项目、原剧本和有效检查点/u);
  assert.match(appShell, /useBuiltinGenerationRun\(\{ projectId: activeProjectId \}\)[\s\S]*builtinGenerationRunProgress[\s\S]*derivePipelinePresentation\([\s\S]*builtinGenerationRun: builtinGenerationRun\.status/u);
  assert.match(appShell, /deriveVisibleWorkbenchTask\(\{ snapshot, activeTask \}\)[\s\S]*retryAllowed: Boolean\([\s\S]*visibleTask\?\.status === "failed"[\s\S]*startTaskAllowed[\s\S]*!monitoredProjectBusy/u);
  assert.match(appShell, /<LazyPromptStudioDrawer[\s\S]*activeTask=\{visibleTask\}/u);
  assert.match(appShell, /retryFailure: \(\) => \{[\s\S]*if \(startTaskAction\) void runTask\(startTaskAction\)/u);
  assert.match(app, /dismissedFailureTaskIds/u);
  assert.match(appShell, /count=\{pendingAssetCount\}/u);
  assert.match(app, /<PendingAssetDialog/u);
  assert.match(app, /if \(startTaskAction\) void runTask\(startTaskAction\)/u);
  assert.doesNotMatch(app, /onFinalized=.*runTask/u);
  assert.match(app, /role=\{toast\.tone === "error" \? "alert" : "status"\}/u);
  assert.doesNotMatch(app, /summary\.currentTaskLabel/u);
  const authorizationCard = appShell.indexOf('<CodexStatusCard');
  const projectTitle = appShell.indexOf('{activeProject?.displayName ?? "选择一个项目"}', authorizationCard);
  assert.ok(authorizationCard >= 0 && authorizationCard < projectTitle);
  assert.match(app, /Codex 任务运行配置/u);
  assert.match(app, /选择 Codex 模型/u);
  assert.match(app, /选择 Codex 思考等级/u);
  assert.match(app, /选择分析并发数/u);
  assert.match(app, /codexRuntimeConfigAdapter\.update/u);
  assert.doesNotMatch(app, /AgentChat|agentChat|agent-chat|Agent 对话|Agent 操作建议/u);
});

test('pending asset review separates model rules, record editing, and dialog orchestration', async () => {
  const dialog = await read('src/ui/features/pending-assets/pending-asset-dialog.tsx');
  const model = await read('src/ui/features/pending-assets/pending-asset-model.ts');
  const records = await read('src/ui/features/pending-assets/pending-asset-records.tsx');
  const comparisons = await read('src/ui/features/pending-assets/pending-asset-comparisons.tsx');

  assert.match(dialog, /from "@\/features\/pending-assets\/pending-asset-model"/u);
  assert.match(dialog, /from "@\/features\/pending-assets\/pending-asset-records"/u);
  assert.match(dialog, /from "@\/features\/pending-assets\/pending-asset-comparisons"/u);
  assert.doesNotMatch(dialog, /function RecordPreview|function FinalRecordEditor|const compatibleTargets =/u);
  assert.match(model, /export const compatibleTargets/u);
  assert.match(records, /export function RecordPreview[\s\S]*export function FinalRecordEditor/u);
  assert.match(dialog, /身份案件并排对比/u);
  assert.match(comparisons, /召回通道：/u);
  assert.match(comparisons, /共同线索：/u);
  assert.match(comparisons, /residual_target: "脚本有限残余目标"/u);
  assert.match(comparisons, /currentEvidence/u);
  assert.match(comparisons, /peerEvidence/u);
  assert.match(dialog, /关联候选：/u);
  assert.match(dialog, /当前待确认：/u);
  assert.match(dialog, /当前正在编辑/u);
  assert.match(dialog, /全新实体/u);
  assert.match(dialog, /复用已有形态/u);
  assert.match(dialog, /同实体新形态/u);
  assert.match(dialog, /targetPendingId/u);
  assert.match(model, /targetKind === "pending"/u);
  assert.match(dialog, /\$\{current\.candidate\}草稿将归并到该资产/u);
  assert.doesNotMatch(dialog, /董宜草稿将归并到该资产/u);
  assert.match(dialog, /右侧关联候选不会被修改/u);
  assert.match(dialog, /跨集语义补漏或脚本生成的有限残余目标/u);
  assert.doesNotMatch(dialog, /正则特征或原文明示关系/u);
  assert.doesNotMatch(dialog, /冲突参考/u);
  assert.match(records, /tone === "conflict" && "border-border bg-muted\/50 text-muted-foreground"/u);
  assert.match(records, /tone === "conflict" && "text-muted-foreground"/u);
  assert.doesNotMatch(records, /tone === "conflict" && "border-warning/u);
  assert.match(dialog, /两侧事实可能来自不同集数，仅供核对人物身份，不作为冲突判定/u);
  assert.doesNotMatch(dialog, /名称不同|阵营不同|首次出场不同|剧本事实不同/u);
});

test('workbench separates controllers, shared domains and app orchestration', async () => {
  const app = await read('src/ui/features/workbench/workbench-app.tsx');
  const adapters = await read('src/ui/features/workbench/workbench-adapters.ts');
  const promptAdapters = await read('src/ui/features/prompt-studio/prompt-studio-adapters.ts');
  const generationAdapters = await read('src/ui/features/generation/generation-adapters.ts');
  const constants = await read('src/ui/features/workbench/workbench-constants.ts');
  const primitives = await read('src/ui/components/ui/feature-primitives.tsx');
  const promptPresetModel = await read('src/ui/features/prompt-studio/presets/prompt-preset-model.ts');
  const promptPresetCodec = await read('src/ui/features/prompt-studio/presets/prompt-preset-codec.mjs');
  const promptPresetContext = await read('src/ui/features/prompt-studio/presets/prompt-preset-context.tsx');
  const promptPresetState = await read('src/ui/features/prompt-studio/presets/use-prompt-preset-state.ts');
  const routeConstants = await read('src/ui/features/prompt-studio/routes/route-constants.ts');
  const batchCustomFields = await read('src/ui/features/generation/configuration/batch-custom-fields.ts');
  const batchCustomFieldsStore = await read('src/ui/features/generation/configuration/batch-custom-fields-store.mjs');
  const pipelineOverview = await read('src/ui/features/workbench/workbench-pipeline-overview.tsx');
  const stageContextMenu = await read('src/ui/features/workbench/workbench-stage-context-menu.tsx');
  const projectPanel = await read('src/ui/features/workbench/workbench-project-panel.tsx');
  const projectSummary = await read('src/ui/features/workbench/workbench-project-summary.tsx');
  const projectDialogs = await read('src/ui/features/workbench/workbench-project-dialogs.tsx');
  const statusBar = await read('src/ui/features/workbench/workbench-status-bar.tsx');
  const taskActivity = await read('src/ui/features/workbench/workbench-task-activity.tsx');
  const codexController = await read('src/ui/features/workbench/use-workbench-codex.ts');
  const projectController = await read('src/ui/features/workbench/use-workbench-projects.ts');
  const pipelineActions = await read('src/ui/features/workbench/use-workbench-pipeline-actions.ts');
  const stageTimings = await read('src/ui/features/workbench/use-workbench-stage-timings.ts');
  const taskController = await read('src/ui/features/workbench/use-workbench-tasks.ts');

  assert.match(app, /<WorkbenchProjectPanel/u);
  assert.match(app, /<PromptStudioLauncher/u);
  assert.match(app, /<WorkbenchPipelineOverview/u);
  assert.match(app, /<WorkbenchProjectDialogs/u);
  assert.match(app, /<WorkbenchStatusBar/u);
  assert.match(app, /<WorkbenchTaskActivity/u);
  assert.match(app, /useWorkbenchCodex\(\{/u);
  assert.match(app, /useWorkbenchProjects\(\{/u);
  assert.match(app, /useWorkbenchPipelineActions\(\{/u);
  assert.match(app, /useWorkbenchStageTimings\(\{/u);
  assert.match(app, /useWorkbenchTasks\(\{/u);
  assert.doesNotMatch(app, /<Dialog open=|<AlertDialog open=|<Progress|id="active-task-log"|Codex SDK 授权状态检测|title="项目任务"|saveStageTimingsWithRetry|stageTimingSaveQueues|workspaceAdapter\.listProjects|controlAdapter\.createProject|controlAdapter\.getTask|controlAdapter\.listTasks/u);
  assert.match(pipelineOverview, /export function WorkbenchPipelineOverview/u);
  assert.match(stageContextMenu, /createPortal[\s\S]*className="fixed z-\[100\][\s\S]*document\.body/u);
  assert.match(projectPanel, /export function WorkbenchProjectPanel/u);
  assert.match(projectSummary, /export function PromptStudioLauncher/u);
  assert.match(projectDialogs, /export function WorkbenchProjectDialogs/u);
  assert.match(statusBar, /export function WorkbenchStatusBar[\s\S]*export function CodexStatusCard/u);
  assert.match(taskActivity, /export function WorkbenchTaskActivity/u);
  assert.match(codexController, /export function useWorkbenchCodex[\s\S]*codexStatusAdapter\.startLogin\(\)[\s\S]*codexRuntimeConfigAdapter\.update/u);
  assert.doesNotMatch(codexController, /AgentChat|agentChat|agent-chat|Agent 对话|Agent 操作建议/u);
  assert.match(projectController, /export function useWorkbenchProjects[\s\S]*workspaceAdapter\.listProjects\(\)[\s\S]*controlAdapter\.createProject/u);
  assert.match(projectController, /selectionIntent[\s\S]*intent !== selectionIntent\.current/u);
  assert.match(pipelineActions, /export function useWorkbenchPipelineActions[\s\S]*controlAdapter\.startTask[\s\S]*resumesAfterDesktopRestart/u);
  assert.doesNotMatch(projectController, /if \(!activeProjectId\) \{[\s\S]{0,180}if \(drawerOpen\) return/u);
  assert.match(app, /if \(drawerOpen\) return[\s\S]{0,220}pendingAssetCount/u);
  assert.match(stageTimings, /export function useWorkbenchStageTimings[\s\S]*createStageTimingSaveCoordinator[\s\S]*checkpointStageTimingModel/u);
  assert.doesNotMatch(stageTimings, /\b(?:clockNow|setClockNow)\b|window\.setInterval/u);
  assert.equal((stageTimings.match(/createStageTimingClock\(\)/gu) ?? []).length, 1);
  assert.match(stageTimings, /dynamic \? stageTimingDisplay\.getSnapshot\(\) : 0/u);
  assert.match(stageTimings, /nowMs - lastCheckpointAt >= CHECKPOINT_INTERVAL_MS[\s\S]{0,160}checkpointAll\(nowMs\)/u);
  assert.match(app, /<WorkbenchStatusBar[\s\S]{0,240}stageTimingDisplay=\{stageTimingDisplay\}/u);
  assert.match(app, /<WorkbenchPipelineOverview[\s\S]{0,760}stageTimingDisplay,/u);
  assert.equal((`${statusBar}\n${pipelineOverview}`.match(/useProjectStageTimingDisplay\(/gu) ?? []).length, 2);
  assert.match(taskController, /export function useWorkbenchTasks[\s\S]*taskRevisionByProject[\s\S]*watchTaskWithRecovery[\s\S]*controlAdapter\.getTask[\s\S]*controlAdapter\.listTasks/u);
  assert.match(adapters, /export const workspaceAdapter = new ProjectWorkspaceAdapter\(\)[\s\S]*export const galleryAdapter/u);
  assert.doesNotMatch(adapters, /BatchControlAdapter|CatalogResolverAdapter|ImagegenHandoffAdapter|RouteClassifierAdapter|RouteModuleAdminAdapter/u);
  assert.match(promptAdapters, /export const promptCatalogAdapter[\s\S]*export const promptRouteAdminAdapter[\s\S]*export const promptRouteClassifierAdapter/u);
  assert.match(generationAdapters, /export const generationBatchAdapter[\s\S]*export const generationRunAdapter[\s\S]*export const generationCatalogAdapter/u);
  assert.doesNotMatch(generationAdapters, /ImagegenHandoffAdapter|generationImagegenAdapter/u);
  assert.match(constants, /export const STYLES[\s\S]*export const REFERENCE_MODES/u);
  assert.doesNotMatch(constants, /PRESET_STORAGE_KEY|BATCH_CUSTOM_FIELDS_STORAGE_KEY|ROUTE_LIST_PAGE_SIZE/u);
  assert.match(promptPresetModel, /PRESET_STORAGE_KEY = "ka-prompt-studio\.route-presets\.v3"/u);
  assert.match(promptPresetModel, /LEGACY_PRESET_STORAGE_KEY = "ka-prompt-studio\.route-presets\.v2"/u);
  assert.match(promptPresetModel, /ACTIVE_PRESET_STORAGE_KEY = "ka-prompt-studio\.active-route-preset\.v1"/u);
  assert.match(batchCustomFields, /export \{ BATCH_CUSTOM_FIELDS_STORAGE_KEY \}/u);
  assert.match(batchCustomFieldsStore, /BATCH_CUSTOM_FIELDS_STORAGE_KEY = 'ka-prompt-studio\.batch-custom-fields\.v1'/u);
  assert.match(routeConstants, /ROUTE_LIST_PAGE_SIZE = 100/u);
  assert.match(primitives, /export function StatusDot[\s\S]*export function EmptyState/u);
  assert.match(promptPresetModel, /decodeStoredPresetStateValue as[\s\S]*export function validatePromptPresetPersistence/u);
  assert.match(promptPresetCodec, /value\?\.version === 1[\s\S]*\[2, 3\]\.includes\(value\?\.version\)/u);
  assert.match(promptPresetContext, /export const PromptPresetContext[\s\S]*export function usePromptPresets/u);
  assert.match(promptPresetState, /export function readStoredPresets[\s\S]*export function usePromptPresetState/u);
});

test('asset overview exposes candidate, formal, partial and waiting states without becoming interactive', async () => {
  const source = await read('src/ui/features/workbench/workbench-project-summary.tsx');
  const component = (await readComponentSource('AssetOverview'))
    .split('export function PromptStudioLauncher', 1)[0];
  for (const text of ['候选 · 分析中', '正式', '部分可用', '待统计', '不可用']) {
    assert.match(source, new RegExp(text, 'u'));
  }
  assert.match(component, /assetCounts\.byType/u);
  assert.doesNotMatch(component, /<button|onClick|role="button"|cursor-pointer/u);
});

test('pipeline summary follows title, screenplay, total progress, visual detail, then six stage cards', async () => {
  const app = await readWorkbenchSource();
  const title = app.indexOf('当前阶段：{currentStageLabel}');
  const source = app.indexOf('当前剧本来源：“{screenplaySource}”');
  const progress = app.indexOf('aria-label="当前流水线真实总进度"');
  const cards = app.indexOf('displayPipelineStages.map');

  assert.ok(title >= 0 && title < source && source < progress && progress < cards);
  assert.match(app, /剧本切分中/u);
  assert.match(app, /剧本分析与累计/u);
  assert.match(app, /剧本分析 - 第 \$\{currentAnalysisEpisode\} 集分析中/u);
  assert.match(app, /analysisStage\.currentEpisode/u);
  assert.match(app, /当前阶段：资产设定生成中/u);
  assert.match(app, /正在处理：/u);
  assert.match(app, /sm:grid-cols-3 xl:grid-cols-6/u);
  assert.match(app, /Excel 制表中/u);
  assert.match(app, /资产生成中/u);
  assert.match(app, /isRunning[\s\S]*LoaderCircle/u);
  assert.match(app, /stage\.state === "complete"[\s\S]*此阶段已完成/u);
  assert.doesNotMatch(app.slice(title, cards), /等待任务/u);
  assert.doesNotMatch(app, /animate-ping/u);
  assert.doesNotMatch(app, /indicatorClassName=\{activePipelineStage/u);
});

test('Prompt Studio keeps four lazy workspaces and delegates batch execution to Generation', async () => {
  const ui = await readUiSource();
  const drawer = await read('src/ui/features/prompt-studio/prompt-studio-drawer.tsx');
  const generationWorkspace = await read('src/ui/features/generation/generation-workspace.tsx');
  const generationController = await read('src/ui/features/generation/use-generation-studio.ts');
  const builtinWorkspace = await read('src/ui/features/generation/configuration/builtin-generation-workspace.tsx');
  const toolbar = await read('src/ui/features/generation/controls/generation-toolbar.tsx');
  const backendSelector = await read('src/ui/features/generation/backends/generation-backend-selector.tsx');
  const apiController = await read('src/ui/features/generation/backends/use-api-generation.ts');
  const apiStatus = await read('src/ui/features/generation/backends/use-api-batch-status.ts');

  for (const text of [
    '本次批量',
    '基础提示词',
    '路由 / 分支',
    '单项检查',
    '用制作说明测试分支',
    '开始智能判断',
    '开发调试：模拟 Agent 回执',
    '智能判断任务详情',
    '最终提示词变化',
    '校验解析'
  ]) assert.match(ui, new RegExp(text, 'u'));

  assert.match(drawer, /orientation="vertical"/u);
  assert.match(drawer, /group\/nav-item relative h-12 w-12 flex-none/u);
  assert.match(drawer, /top-4 -left-3[^"\n]*-translate-x-full/u);
  assert.match(drawer, /sm:group-hover\/nav-item:w-52/u);
  assert.equal((drawer.match(/React\.lazy\(/gu) ?? []).length, 4);
  for (const entry of [
    '@/features/generation/generation-workspace',
    '@/features/prompt-studio/templates/template-studio',
    '@/features/prompt-studio/routes/route-studio',
    '@/features/prompt-studio/validation/validation-studio'
  ]) assert.match(drawer, new RegExp(`import\\("${entry.replaceAll('/', '\\/')}"\\)`, 'u'));
  assert.match(drawer, /<React\.Suspense fallback=\{<FeaturePageSkeleton \/>\}>/u);
  assert.match(drawer, /active=\{open && tab === "batch"\}/u);

  assert.match(generationWorkspace, /const studio = useGenerationStudio/u);
  assert.match(generationWorkspace, /<GenerationToolbar/u);
  assert.match(generationWorkspace, /<BuiltinGenerationWorkspace/u);
  assert.match(generationWorkspace, /<ApiGenerationWorkspace/u);
  assert.doesNotMatch(generationWorkspace, /React\.useEffect|generationBatchAdapter|generationImagegenAdapter/u);
  assert.match(generationController, /useGenerationConfiguration/u);
  assert.match(generationController, /useReferenceLibrary/u);
  assert.match(generationController, /useGenerationActions/u);
  assert.match(generationController, /useBuiltinGenerationRun/u);
  assert.match(generationController, /useApiGeneration/u);

  assert.match(builtinWorkspace, /type="file"[^>]*multiple[^>]*onChange=\{\(event\) => void references\.uploadReferences/u);
  assert.match(builtinWorkspace, /references\.uploadReferences\(event\.dataTransfer\.files\)/u);
  assert.doesNotMatch(builtinWorkspace, /files\?\.\[0\]/u);
  assert.match(builtinWorkspace, /点击可多选图片，或一次拖入多张参考图/u);
  assert.match(toolbar, /<GenerationBackendSelector backend=\{backend\} onBackendChange=\{onBackendChange\} \/>/u);
  assert.match(toolbar, /暂停任务/u);
  assert.doesNotMatch(toolbar, /取消本次派发|重新尝试接管|回收卡住会话/u);
  assert.match(backendSelector, /onValueChange=\{changeBackend\}/u);
  assert.match(backendSelector, /username\.trim\(\) !== "admin" \|\| password !== "123"/u);
  assert.match(backendSelector, /验证 Infinite Canvas API 使用权限/u);

  assert.match(apiController, /https:\/\/canvas\.dopamine\.video/u);
  assert.match(apiController, /window\.kaDesktopBridge\?\.loadApiCatalog/u);
  assert.match(apiController, /window\.kaDesktopBridge\?\.startApiBatch/u);
  assert.match(apiController, /Infinite Canvas API 批量出图已受理，正在跟踪执行结果/u);
  assert.match(apiStatus, /getApiBatchStatus/u);
  assert.match(apiStatus, /notifyTerminal: false/u);
  assert.match(apiStatus, /let outageReported = false[\s\S]*failures > 5 && !outageReported[\s\S]*正在继续重连/u);
  assert.doesNotMatch(ui, /API 后端界面已保留|正式 API 任务桥尚未接入|id="api-key"|id="api-endpoint"/u);
});

test('prompt fields remain one continuous document with one aligned value start', async () => {
  const fields = await read('src/ui/features/prompt-studio/fields/prompt-field-list.tsx');
  const templateStudio = await read('src/ui/features/prompt-studio/templates/template-studio.tsx');
  const templateState = await read('src/ui/features/prompt-studio/templates/use-template-studio.ts');
  const batchConfiguration = await read('src/ui/features/generation/configuration/batch-configuration.mjs');
  const select = await read('src/ui/components/ui/select.tsx');

  assert.match(fields, /onReorder\?: \(fromIndex: number, toIndex: number\) => void/u);
  assert.doesNotMatch(fields, /\bGripVertical\b/u);
  assert.match(fields, /grid min-w-0 grid-cols-\[minmax\(6\.5rem,8rem\)_minmax\(0,1fr\)\].*sm:grid-cols-\[10\.5rem_minmax\(0,1fr\)\]/u);
  assert.match(fields, /items-start justify-end gap-0\.5/u);
  assert.match(fields, /text-right/u);
  assert.match(fields, /aria-hidden="true" className="shrink-0">:<\/span>/u);
  assert.match(fields, /是否启用 AI 判断/u);
  assert.match(fields, /<Switch[\s\S]*checked=\{agentDecisionActive\}[\s\S]*onCheckedChange/u);
  assert.match(fields, /mb-1 flex justify-end pr-3/u);
  assert.match(fields, /flex min-h-8 items-center justify-end/u);
  assert.match(fields, /_2rem_6\.75rem/u);
  assert.doesNotMatch(fields, /_6\.75rem_2rem/u);
  assert.doesNotMatch(fields, /<Bot|AI 判断\{agentPlaceholders/u);
  assert.doesNotMatch(fields, /border-b/u);
  assert.match(batchConfiguration, /const merged = await promptSource\.mergeTemplateFields\([\s\S]*formalFields: resolved\.promptFields/u);
  assert.match(templateState, /setDraftFields\(normalizeTemplateFieldOrder\(resolved\.promptFields, saved\?\.promptFields\)\)/u);
  assert.match(templateStudio, /onReorder=\{reorderField\}/u);
  assert.match(templateStudio, /按住可排序字段的整行即可拖动/u);
  assert.match(select, /select-value\]\]:truncate/u);
});

test('prompt field rows use long-press sorting while fixed routing fields stay anchored', async () => {
  const fields = await read('src/ui/features/prompt-studio/fields/prompt-field-list.tsx');
  const fieldDrag = await read('src/ui/features/prompt-studio/fields/use-prompt-field-drag.ts');
  const templateStudio = await read('src/ui/features/prompt-studio/templates/template-studio.tsx');
  const templateState = await read('src/ui/features/prompt-studio/templates/use-template-studio.ts');
  const fieldOrder = await read('src/ui/features/prompt-studio/fields/template-field-order.mjs');

  assert.match(templateState, /from "@\/features\/prompt-studio\/fields\/template-field-order\.mjs"/u);
  assert.match(fieldOrder, /const TEMPLATE_FIELD_REORDER_LOCKED_LABELS = new Set\(\["use case", "asset type"\]\)/u);
  assert.match(fieldOrder, /const TEMPLATE_FIELD_REORDER_LOCKED_ORDER = \["use case", "asset type"\]/u);
  assert.match(fieldOrder, /export function templateFieldReorderIsLocked\(field\) \{[\s\S]*TEMPLATE_FIELD_REORDER_LOCKED_LABELS\.has\(String\(field\?\.label \|\| ""\)\.trim\(\)\.toLocaleLowerCase\("en-US"\)\)/u);
  assert.match(templateStudio, /onReorder=\{reorderField\} isReorderLocked=\{isReorderLocked\}/u);
  assert.match(fieldOrder, /export function reorderTemplateFields\(fields, fromIndex, toIndex\) \{[\s\S]*crossesLockedField[\s\S]*templateFieldReorderIsLocked\(fields\[fromIndex\]\) \|\| crossesLockedField/u);
  assert.match(templateState, /isReorderLocked: templateFieldReorderIsLocked/u);
  assert.match(fieldOrder, /const movableFields = orderedFields\.filter\(\(field\) => !templateFieldReorderIsLocked\(field\)\)[\s\S]*const lockedFields = TEMPLATE_FIELD_REORDER_LOCKED_ORDER[\s\S]*\.map\(\(lockedLabel\) => orderedFields\.find\(\(field\) => \([\s\S]*\.toLocaleLowerCase\("en-US"\) === lockedLabel[\s\S]*\.filter\(Boolean\)[\s\S]*return \[\.\.\.lockedFields, \.\.\.movableFields\]/u);
  assert.doesNotMatch(fieldOrder, /formalIndex|anchoredFields\.splice/u);
  assert.match(templateStudio, /Use case 与 Asset type 始终固定在顶部/u);

  assert.match(fields, /isReorderLocked\?: \(field: PromptField, index: number\) => boolean/u);
  assert.match(fields, /const dragController = usePromptFieldDrag/u);
  assert.match(fieldDrag, /const ROW_DRAG_HOLD_MS = \d+/u);
  assert.match(fields, /const reorderLocked = Boolean\(editable && onReorder && isReorderLocked\?\.\(field, index\)\)[\s\S]*const reorderable = Boolean\(editable && onReorder && !reorderLocked\)/u);
  assert.match(fields, /data-prompt-field-index=\{index\}[\s\S]*data-prompt-field-reorderable=\{reorderable \? "true" : undefined\}[\s\S]*data-prompt-field-reorder-locked=\{reorderLocked \? "true" : undefined\}/u);
  assert.match(fields, /onPointerDown=\{reorderable \? \(event\) => startRowDrag\(event, index, field\.label\) : undefined\}/u);
  assert.match(fieldDrag, /pendingRowDragRef\.current = pending[\s\S]*window\.setTimeout\([\s\S]*pointerDragIndexRef\.current = index[\s\S]*ROW_DRAG_HOLD_MS\)/u);
  assert.match(fieldDrag, /\(event\.target as HTMLElement\)\.closest\("button, \[role='switch'\]"\)/u);
  assert.match(fieldDrag, /document\.addEventListener\("pointermove", continuePointerDrag, \{ passive: false \}\)/u);
  assert.match(fieldDrag, /elementFromPoint\(event\.clientX, event\.clientY\)\?\.closest\("\[data-prompt-field-index\]"\)/u);

  assert.match(fieldDrag, /const canReorderField[\s\S]*isReorderLocked\?\.\(fields\[fromIndex\], fromIndex\)[\s\S]*fields\.some\([\s\S]*isReorderLocked\?\.\(field, index\)/u);
  assert.match(fieldDrag, /const reorderWithKeyboard[\s\S]*event\.altKey[\s\S]*\["ArrowUp", "ArrowDown"\][\s\S]*canReorderField\(index, targetIndex\)[\s\S]*onReorder\?\.\(index, targetIndex\)/u);
  assert.doesNotMatch(fields, /pendingRowDragRef|document\.addEventListener\("pointermove"/u);
});

test('prompt field drag motion follows the pointer, shifts neighbors, and settles accessibly', async () => {
  const fields = await read('src/ui/features/prompt-studio/fields/prompt-field-list.tsx');
  const fieldDrag = await read('src/ui/features/prompt-studio/fields/use-prompt-field-drag.ts');

  assert.match(fieldDrag, /style\.setProperty\("--prompt-field-drag-y", `\$\{nextTranslateY\}px`\)/u);
  assert.match(fields, /transform: `translate3d\(0, var\(--prompt-field-drag-y, 0px\), 0\) scale\(\$\{reduceMotion \? 1 : 1\.0\d+\}\)`/u);

  assert.match(fieldDrag, /if \(label === activeDragLabelRef\.current\) continue[\s\S]*const deltaY = beforeRect\.top - row\.getBoundingClientRect\(\)\.top[\s\S]*row\.style\.transform = `translate3d\(0, \$\{deltaY\}px, 0\)`[\s\S]*window\.requestAnimationFrame\(\(\) => \{[\s\S]*row\.style\.transition = "transform 320ms cubic-bezier\(0\.22, 1, 0\.36, 1\)"[\s\S]*row\.style\.transform = "translate3d\(0, 0, 0\)"/u);
  assert.match(fieldDrag, /activeRow\.style\.transition = "transform 280ms cubic-bezier\(0\.22, 1, 0\.36, 1\)"[\s\S]*activeRow\.style\.removeProperty\("--prompt-field-drag-y"\)/u);

  assert.match(fieldDrag, /const reduceMotion = window\.matchMedia\("\(prefers-reduced-motion: reduce\)"\)\.matches[\s\S]*if \(beforeRects && !reduceMotion\)/u);
  assert.match(fieldDrag, /settleWithMotion = currentTransform !== "none" && !window\.matchMedia\("\(prefers-reduced-motion: reduce\)"\)\.matches/u);
});

test('AI judgment switch initializes requirements without a redundant edit button', async () => {
  const fields = await read('src/ui/features/prompt-studio/fields/prompt-field-list.tsx');
  const agentDialog = await read('src/ui/features/prompt-studio/fields/prompt-field-agent-dialog.tsx');

  assert.match(fields, /const agentEditorTriggerRef = React\.useRef<HTMLButtonElement \| null>\(null\)/u);
  assert.match(fields, /onClick=\{\(event\) => \{[\s\S]*agentEditorTriggerRef\.current = event\.currentTarget[\s\S]*setAgentEditor\(/u);
  assert.match(fields, /aria-haspopup=\{agentDecisionActive \? undefined : "dialog"\}/u);
  assert.match(fields, /aria-controls=\{agentDecisionActive \? undefined : `\$\{idPrefix\}-agent-dialog`\}/u);
  assert.match(fields, /aria-expanded=\{agentEditor\?\.index === index\}/u);
  assert.doesNotMatch(fields, /Pencil|编辑“\$\{field\.label\}”的 AI 判断需求|requirements: agentPlaceholders\.map/u);
  assert.match(fields, /<PromptFieldAgentDialog/u);
  assert.match(agentDialog, /这里只修改已有占位符的判断需求；字段中的其他固定文字会原样保留/u);
  assert.match(agentDialog, /onCloseAutoFocus=\{\(event\) => \{[\s\S]*event\.preventDefault\(\)[\s\S]*triggerRef\.current\?\.focus\(\)/u);
  assert.match(agentDialog, /const missing = !requirement\.trim\(\)[\s\S]*const invalid = !agentRequirementIsValid\(requirement\)/u);
  assert.match(agentDialog, /具体判断需求\{editor\.requirements\.length[\s\S]*（必填）/u);
  assert.match(agentDialog, /value=\{requirement\}[\s\S]*required[\s\S]*aria-invalid=\{invalid\}[\s\S]*aria-describedby=\{`\$\{requirementId\}-help`\}/u);
  assert.match(agentDialog, /\{missing[\s\S]*请填写具体判断需求；此项为必填。[\s\S]*需求必须是单行文字，且不能包含【】。/u);
  assert.match(agentDialog, /disabled=\{!editor\?\.requirements\.every\(agentRequirementIsValid\)\}/u);
  assert.doesNotMatch(fields, /<Dialog|onCloseAutoFocus/u);
});

test('route preset and branch exchange uses desktop save and atomic multi-file conflict review', async () => {
  const app = await readUiSource();
  const routeSource = await readComponentSource('RouteStudio');
  const routeDialogs = await read('src/ui/features/prompt-studio/routes/route-studio-dialogs.tsx');
  const routeImportPlanner = await read('src/ui/features/prompt-studio/presets/route-import-planner.ts');
  const routePresetActions = await read('src/ui/features/prompt-studio/presets/use-route-preset-actions.ts');
  const routeController = await read('src/ui/features/prompt-studio/routes/use-route-studio.ts');
  const promptDrawer = await read('src/ui/features/prompt-studio/prompt-studio-drawer.tsx');
  const presetStateHook = await read('src/ui/features/prompt-studio/presets/use-prompt-preset-state.ts');
  const templateController = await read('src/ui/features/prompt-studio/templates/use-template-studio.ts');

  assert.match(app, /saveJsonFile\?:/u);
  assert.match(app, /await nativeSave\(\{ suggestedName: safeFilename, jsonText \}\)/u);
  assert.match(app, /await downloadJson/u);
  assert.match(app, />新建预设</u);
  assert.match(app, /已新建独立预设/u);
  assert.match(app, /templates: activePreset\.templates/u);
  assert.match(app, /templates: clone\(artifact\.value\.templates\)/u);
  assert.match(app, /readTemplateDraft\([\s\S]*requested\.templates/u);
  assert.match(app, /withTemplateDraft\(activePreset\.templates/u);
  assert.match(app, /导入分支（可多选）/u);
  assert.match(app, /type="file" accept="\.json" multiple/u);
  assert.match(app, /所选文件中有不同版本/u);
  assert.match(app, /所选文件中有 \$\{distinctVersions\.length\} 个版本/u);
  assert.match(app, /相同并跳过/u);
  assert.match(app, /取消则整批不写入/u);
  assert.match(app, /new Map\(\[\.\.\.preset\.modules, \.\.\.incoming\.modules\]/u);
  assert.match(routeSource, /<RouteStudioDialogs studio=\{dialogStudio\} \/>/u);
  assert.match(routeSource, /<RoutePresetsPanel studio=\{presetsPanelStudio\} \/>/u);
  assert.match(routeSource, /<RouteModuleList studio=\{moduleListStudio\} \/>/u);
  assert.match(routeSource, /<RouteModuleSettings module=\{module\} commitModule=\{commitModule\} \/>/u);
  assert.match(routeSource, /<RouteOperationsWorkspace/u);
  assert.match(routeSource, /<RouteClassificationWorkspace/u);
  assert.match(routeDialogs, /export function RouteStudioDialogs/u);
  assert.doesNotMatch(routeSource, /<AlertDialog/u);
  assert.doesNotMatch(routeSource, /<Dialog open=/u);
  assert.doesNotMatch(routeSource, /id="route-presets-panel"/u);
  assert.doesNotMatch(routeSource, /formalModuleIds\.has\(entry\.id\)/u);
  assert.match(routeSource, /const controller = useRouteStudio\(\{ active, notify \}\)/u);
  assert.match(routeController, /const presetActions = useRoutePresetActions/u);
  assert.match(routeController, /const classificationStudio = useRouteClassification/u);
  assert.doesNotMatch(routeController, /scopeFilteredModules/u);
  assert.match(routeController, /if \(!query\) return modules/u);
  assert.doesNotMatch(routeSource, /React\.useState|React\.useEffect|catalogAdapter\.|routeAdminAdapter\./u);
  assert.match(routePresetActions, /const snapshot = importStateRef\.current!\.snapshot\(\)/u);
  assert.match(routePresetActions, /planRouteImport\(\{[\s\S]{0,240}presets: snapshotPresets/u);
  assert.match(routePresetActions, /isCurrent\(snapshot\.generation\)/u);
  assert.match(routePresetActions, /routePresetMergeTargetIndex\(preset, next\)/u);
  assert.match(routePresetActions, /setSelectedModuleId\(selectedModule\?\.id \?\? null\)/u);
  assert.match(routePresetActions, /setModule\(selectedModule\)/u);
  assert.match(routeImportPlanner, /function planPresetImports/u);
  assert.match(routeImportPlanner, /function planBranchImports/u);
  assert.match(promptDrawer, /usePromptPresetState\(\)/u);
  assert.doesNotMatch(promptDrawer, /localStorage|promptPresetStateAdapter/u);
  assert.match(presetStateHook, /promptPresetStateAdapter\.load\(\)/u);
  assert.match(presetStateHook, /promptPresetStateAdapter\.save\(/u);
  assert.match(presetStateHook, /const requestedEditGeneration = editGeneration\.current[\s\S]*editedWhileLoading[\s\S]*!editedWhileLoading/u);
  assert.match(presetStateHook, /const setActivePresetId[\s\S]{0,180}editGeneration\.current \+= 1[\s\S]{0,120}setActivePresetIdState/u);
  assert.match(templateController, /activePreset\?\.templates, asset, notify, referenceMode, style/u);
  assert.doesNotMatch(routeSource, /parseRouteExchangeArtifact|distinctVersions|createPresetPackage/u);
});

test('dark route checkboxes keep a high-contrast checked indicator', async () => {
  const checkbox = await read('src/ui/components/ui/checkbox.tsx');
  assert.match(checkbox, /dark:data-\[state=unchecked\]:bg-input\/20/u);
  assert.match(checkbox, /dark:data-\[state=checked\]:bg-primary/u);
  assert.match(checkbox, /dark:data-\[state=checked\]:text-primary-foreground/u);
  assert.match(checkbox, /stroke-\[3\]/u);
  assert.doesNotMatch(checkbox, /(?:^|\s)dark:bg-input\/20/u);
});

test('Generation saves one snapshot and delegates the durable run to the supervisor', async () => {
  const app = await readUiSource();
  const generationController = await read('src/ui/features/generation/use-generation-studio.ts');
  const generationActions = await read('src/ui/features/generation/controls/use-generation-actions.ts');
  const batchConfiguration = await read('src/ui/features/generation/configuration/batch-configuration.mjs');
  const draftReducer = await read('src/ui/features/generation/configuration/generation-draft-reducer.mjs');
  const promptSource = await read('src/ui/features/prompt-studio/generation-prompt-source.ts');
  const routeSource = await readComponentSource('RouteStudio');

  assert.match(generationController, /deriveGenerationCommandState/u);
  assert.match(generationController, /useBuiltinGenerationRun/u);
  assert.match(generationActions, /generationRunAdapter\.start\([\s\S]*expectedPresetConfirmedAt/u);
  assert.match(generationActions, /generationRunAdapter\.continueRun/u);
  assert.match(generationActions, /generationRunAdapter\.pause/u);
  assert.match(generationActions, /generationRunAdapter\.cancel/u);
  assert.match(generationActions, /const cancelled = await generationRunAdapter\.cancel[\s\S]*cancelled\.phase === "cancelled"[\s\S]*QUEUE_DISCARDED/u);
  assert.match(generationActions, /系统正在回收在途任务，完成后会解除项目占用/u);
  assert.doesNotMatch(generationActions, /runTask\("classify-prompt-branches"\)|waitForReady|prepareImagegen|retryImagegenHandoff/u);
  assert.match(generationActions, /resolvePrompt:\s*generationCatalogAdapter\.resolve\.bind\(generationCatalogAdapter\)/u);
  assert.doesNotMatch(generationActions, /resolvePrompt:\s*generationCatalogAdapter\.resolve\s*[,}]/u);
  assert.doesNotMatch(routeSource, /runTask\("classify-prompt-branches"\)/u);
  assert.match(batchConfiguration, /promptSource\.hasTemplateFields/u);
  assert.match(batchConfiguration, /promptSource\.mergeTemplateFields/u);
  assert.match(batchConfiguration, /promptOverridesBySheet/u);
  assert.match(draftReducer, /draftRevision: state\.draftRevision \+ 1/u);
  assert.match(draftReducer, /SAVE_CONFIRMED[\s\S]*state\.draftRevision === action\.revision/u);
  assert.match(draftReducer, /PREPARE_CONFIRMED[\s\S]*preparedRevision: action\.revision/u);
  assert.match(promptSource, /presetId: preset\.id/u);
  assert.match(promptSource, /revisionKey: `\$\{preset\.id\}:\$\{preset\.revision\}`/u);
  assert.match(promptSource, /normalizeTemplateFieldOrder\(formalFields, draft\.promptFields\)/u);
  assert.match(app, /AI 判断.*【由agent 具体判断说明：…】.*普通文字和空值仍按固定配置处理/u);
  assert.match(app, /agentDecisionTags/u);
  assert.match(app, /保留当前草稿/u);
  assert.match(app, /function RouteFieldPreview/u);
  assert.match(app, /点击字段查看详情/u);
  assert.match(app, /group-open:rotate-90/u);
});

test('Infinite Canvas opens both batch modes and automatically loads authenticated project and model lists', async () => {
  const app = await readUiSource();
  const runner = await read('engine/scripts/commands/start_api_batch.ps1');
  const runnerContracts = await read('engine/scripts/commands/lib/api-batch-contracts.ps1');
  const runnerState = await read('engine/scripts/commands/lib/api-batch-state.ps1');
  const runnerHeadless = await read('engine/scripts/commands/lib/api-batch-headless.ps1');
  const runnerDialogLayout = await read('engine/scripts/commands/lib/api-batch-dialog-layout.ps1');
  const runnerDialog = await read('engine/scripts/commands/lib/api-batch-dialog.ps1');
  const runnerForm = await read('engine/scripts/commands/lib/api-batch-form.ps1');
  const runnerLaunch = await read('engine/scripts/commands/lib/api-batch-launch.ps1');
  const runnerSource = [runner, runnerContracts, runnerState, runnerHeadless, runnerDialogLayout, runnerDialog, runnerForm, runnerLaunch].join('\n');

  assert.match(app, /连接账号并读取项目 \/ 模型/u);
  assert.match(app, /const loadCatalog = window\.kaDesktopBridge\?\.loadApiCatalog/u);
  assert.match(app, /<Button[^>]*onClick=\{\(\) => void connectCatalog\(\)\}[^>]*>[\s\S]*?连接账号/u);
  assert.match(app, /window\.kaDesktopBridge\?\.startApiBatch/u);
  assert.match(runnerSource, /使用文件夹中的图片批量重绘/u);
  assert.match(runnerSource, /开始 API 批量出图/u);
  assert.match(runnerSource, /-Uri "\$baseUrl\/api\/v1\/models" `\s+-Headers \$headers/u);
  assert.match(runnerSource, /\$connectButton\.PerformClick\(\)/u);
  assert.match(runnerSource, /\$parsedWorkers = 0[\s\S]*?TryParse\([^\n]+\[ref\]\$parsedWorkers\)/u);
  assert.match(runner, /无限画板 API 启动失败/u);
});

test('Prompt Studio uses one in-window overlay stage with repeatable open and close', async () => {
  const app = await readWorkbenchAndStudioSource();
  const openStart = app.indexOf('const setStudioOpen');
  const openSource = app.slice(openStart, app.indexOf('React.useEffect', openStart));

  assert.match(app, /"closed" \| "opening" \| "open" \| "closing"/u);
  assert.match(app, /drawerMounted/u);
  assert.match(app, /prompt-studio-stage fixed right-3 bottom-3/u);
  assert.match(app, /setStudioOpen\(!drawerOpen, "batch"\)/u);
  assert.match(openSource, /setDrawerOpen\(true\)/u);
  assert.match(openSource, /setDrawerOpen\(false\)/u);
  assert.doesNotMatch(openSource, /setStudioDrawerOpen|queueNativeStudioStage/u);
  assert.match(app, /aria-expanded=\{drawerOpen\}/u);
  assert.match(app, /id="prompt-studio-drawer"/u);
  assert.match(app, /aria-label="返回主监听窗口"/u);
  assert.match(app, /role="dialog"/u);
  assert.match(app, /event\.key === "Tab" && drawerOpen/u);
  assert.match(app, /"top-10 left-12 sm:top-14 sm:left-56 lg:left-60"/u);
  assert.doesNotMatch(openSource, /width:/u);
});

test('background polling does not repaint heavy Prompt Studio editors while scrolling', async () => {
  const app = await readWorkbenchAndStudioSource();
  const drawer = await read('src/ui/features/prompt-studio/prompt-studio-drawer.tsx');
  const generationRun = await read('src/ui/features/generation/progress/use-builtin-generation-run.ts');
  const routeClassification = await read('src/ui/features/prompt-studio/routes/use-route-classification.ts');
  const routeModuleList = await read('src/ui/features/prompt-studio/routes/route-module-list.tsx');
  const routeController = await read('src/ui/features/prompt-studio/routes/use-route-studio.ts');

  assert.match(app, /(?:export )?const MemoPromptStudioDrawer = React\.memo\(PromptStudioDrawer\)/u);
  assert.match(app, /LazyPromptStudioDrawer/u);
  assert.equal((drawer.match(/React\.lazy\(/gu) ?? []).length, 4);
  assert.match(drawer, /active=\{open && tab === "batch"\}/u);
  assert.match(generationRun, /const ACTIVE_POLL_MS = 2_500/u);
  assert.match(generationRun, /activeProjectRef\.current === requestedProjectId/u);
  assert.match(generationRun, /window\.setTimeout\(poll, active \? ACTIVE_POLL_MS : IDLE_POLL_MS\)/u);
  assert.doesNotMatch(generationRun, /setInterval|useImagegenStatus|createTrailingPoller/u);
  assert.doesNotMatch(app, /backdrop-blur/u);
  assert.doesNotMatch(app, /brightness-\[0\.88\]/u);
  assert.doesNotMatch(app, /transition-\[transform,filter,border-radius\]/u);
  assert.doesNotMatch(app, /snapshotLoading|setSnapshotLoading/u);
  assert.doesNotMatch(app, /<MemoPromptStudioDrawer[\s\S]*?snapshot=\{snapshot\}/u);
  assert.match(app, /if \(drawerOpen\) return[\s\S]*await refreshProjects\(!initial\)[\s\S]*document\.hidden \? 12000 : 3000/u);
  assert.match(app, /projectListGate[\s\S]*createLatestRequestGate[\s\S]*isCurrent\(requestToken\)/u);
  assert.match(app, /snapshotGate = React\.useRef\(createLatestRequestGate\(\)\)/u);
  assert.equal((app.match(/snapshotGate\.current\.begin\(\)/gu) ?? []).length, 2);
  assert.match(app, /snapshotGate\.current\.isCurrent\(snapshotRequestToken\)/u);
  assert.match(app, /snapshotGate\.current\.invalidate\(\)/u);
  assert.match(app, /if \(drawerOpen\) return[\s\S]*workspaceAdapter\.getSnapshot/u);
  assert.match(app, /return unchanged \? current : next/u);
  assert.match(routeClassification, /const availableForScope = React\.useMemo/u);
  assert.match(routeController, /const classificationStudio = useRouteClassification/u);
  assert.match(routeModuleList, /formalModuleIds\.has\(entry\.id\)/u);
});

test('editing a route module invalidates an in-flight classification and its receipt', async () => {
  const routeController = await read('src/ui/features/prompt-studio/routes/use-route-studio.ts');
  const routeClassification = await read('src/ui/features/prompt-studio/routes/use-route-classification.ts');
  assert.match(routeController, /const commitModule[\s\S]*?invalidateClassificationRef\.current\(\)[\s\S]*?setModule\(normalized\)/u);
  assert.match(routeController, /invalidateClassificationRef\.current = classificationStudio\.invalidateClassification/u);
  assert.match(routeClassification, /const invalidateClassification[\s\S]*?classificationGate\.current\.invalidate\(\)[\s\S]*?setClassificationReceipt\(null\)/u);

  const gate = createLatestRequestGate();
  let releaseReceipt;
  let classificationReceipt = { selectedId: 'route-a' };
  const token = gate.begin();
  const classification = new Promise((resolve) => { releaseReceipt = resolve; });
  const result = classification.then((receipt) => {
    if (gate.isCurrent(token)) classificationReceipt = receipt;
  });

  gate.invalidate();
  classificationReceipt = null;
  assert.equal(gate.isCurrent(token), false);
  releaseReceipt({ selectedId: 'route-a' });
  await result;
  assert.equal(classificationReceipt, null);
  const savedTests = classificationReceipt?.selectedId === 'route-a' ? 1 : 0;
  assert.equal(savedTests, 0);
});
