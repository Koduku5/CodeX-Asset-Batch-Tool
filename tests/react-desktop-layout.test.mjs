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

const readScreenplayPipelineSource = async () => (await Promise.all([
  read('src/ui/features/workbench/screenplay-pipeline-panel.tsx'),
  read('src/ui/features/workbench/screenplay-pipeline-model.ts'),
  read('src/ui/features/workbench/screenplay-pipeline-runtime.tsx'),
  read('src/ui/features/workbench/screenplay-review-workspace.tsx'),
  read('src/ui/features/workbench/use-screenplay-pipeline-actions.ts'),
  read('src/ui/features/workbench/use-screenplay-pipeline-controller.ts'),
  read('src/ui/features/workbench/use-screenplay-pipeline-presentation.ts'),
])).join('\n');

const readWorkbenchSource = async () => (await Promise.all([
  read('src/ui/features/workbench/workbench-types.ts'),
  read('src/ui/features/workbench/workbench-adapters.ts'),
  read('src/ui/services/application-adapters.ts'),
  read('src/ui/features/workbench/workbench-constants.ts'),
  read('src/ui/features/workbench/workbench-utils.ts'),
  read('src/ui/components/ui/feature-primitives.tsx'),
  read('src/ui/lib/app-types.ts'),
  read('src/ui/lib/asset-catalog.ts'),
  read('src/ui/features/workbench/workbench-app.tsx'),
  read('src/ui/features/workbench/workbench-shell.tsx'),
  read('src/ui/features/workbench/use-workbench-navigation.ts'),
  read('src/ui/features/workbench/workbench-view-model.ts'),
  read('src/ui/features/workbench/use-workbench-codex.ts'),
  read('src/ui/features/workbench/use-workbench-projects.ts'),
  read('src/ui/features/workbench/use-workbench-pipeline-actions.ts'),
  read('src/ui/features/workbench/use-workbench-stage-timings.ts'),
  read('src/ui/features/workbench/use-workbench-tasks.ts'),
  read('src/ui/features/workbench/workbench-status-bar.tsx'),
  read('src/ui/features/workbench/workbench-project-actions.tsx'),
  read('src/ui/features/workbench/workbench-pipeline-overview.tsx'),
  read('src/ui/features/workbench/workbench-stage-card.tsx'),
  read('src/ui/features/workbench/external-asset-workbook-registration.tsx'),
  read('src/ui/features/workbench/use-workbench-stage-card-actions.ts'),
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

test('portalled select options keep a semantic foreground color in the dark studio theme', async () => {
  const select = await read('src/ui/components/ui/select.tsx');

  assert.match(select, /data-slot="select-content"[\s\S]*text-popover-foreground/u);
  assert.match(select, /data-slot="select-item"[\s\S]*text-popover-foreground/u);
});

test('generation configuration keeps its card and portalled selects legible on the dark command surface', async () => {
  const [toolbar, backendSelector, generationStyles, select] = await Promise.all([
    read('src/ui/features/generation/controls/generation-toolbar.tsx'),
    read('src/ui/features/generation/backends/generation-backend-selector.tsx'),
    read('src/ui/features/workbench/workbench-generation-batch-workspace.css'),
    read('src/ui/components/ui/select.tsx'),
  ]);

  assert.match(generationStyles, /\.generation-dock-config-card \{[\s\S]*color: var\(--command-text\);/u);
  assert.match(toolbar, /<SelectContent tone="command-dark">/u);
  assert.match(backendSelector, /<SelectContent tone="command-dark">/u);
  assert.match(select, /tone === "command-dark"[\s\S]*\[data-slot=select-item\].*!text-neutral-200/u);
});

test('React desktop shell exposes the 1.2.4 production command center contract', async () => {
  const [app, shell, destinations, sidebar, dashboard, pipeline, stageCard, inspector, runtime, monitorBackground, lightPillar, css, screenplayRuntime] = await Promise.all([
    read('src/ui/features/workbench/workbench-app.tsx'),
    read('src/ui/features/workbench/workbench-shell.tsx'),
    read('src/ui/features/workbench/workbench-destination-surfaces.tsx'),
    read('src/ui/features/workbench/workbench-command-sidebar.tsx'),
    read('src/ui/features/workbench/workbench-asset-dashboard.tsx'),
    read('src/ui/features/workbench/workbench-pipeline-overview.tsx'),
    read('src/ui/features/workbench/workbench-stage-card.tsx'),
    read('src/ui/features/workbench/workbench-command-inspector.tsx'),
    read('src/ui/features/workbench/workbench-runtime-controls.tsx'),
    read('src/ui/features/workbench/workbench-monitor-background.tsx'),
    read('src/ui/components/ui/light-pillar.tsx'),
    read('src/ui/styles/globals.css'),
    read('src/ui/features/workbench/use-workbench-screenplay-runtime.ts'),
  ]);

  assert.match(app, /<WorkbenchCommandSidebar[\s\S]*<WorkbenchAssetDashboard[\s\S]*<WorkbenchPipelineOverview[\s\S]*<WorkbenchCommandInspector/u);
  assert.match(app, /destination === "monitor"[\s\S]*<WorkbenchMonitorBackground motionLevel=\{motionMode\} reduced=\{reducedMotion\}/u);
  assert.match(shell, /stored === "reduced" \? "soft" : "standard"/u);
  assert.match(shell, /document\.documentElement\.dataset\.motion = "full"[\s\S]*dataset\.motionLevel = motionMode[\s\S]*safeStorageSet\("ka-prompt-studio\.motion", motionMode\)/u);
  assert.match(inspector, /动效强度[\s\S]*motionMode === "soft" \? "柔和"[\s\S]*motionMode === "vivid" \? "增强" : "标准"/u);
  assert.match(monitorBackground, /React\.lazy\(\(\) => import\("@\/components\/ui\/light-pillar"\)\)/u);
  assert.match(monitorBackground, /if \(reduced\)[\s\S]*setReady\(false\)[\s\S]*requestIdleCallback/u);
  assert.match(monitorBackground, /visualRef\.current\?\.closest<HTMLElement>\("\.command-root"\)[\s\S]*activityRoot\.addEventListener\("pointerdown"[\s\S]*activityRoot\.addEventListener\("keydown"[\s\S]*activityRoot\.addEventListener\("wheel"/u);
  assert.match(monitorBackground, /now - lastRestartAt < 500[\s\S]*setRestartSignal\(\(value\) => value \+ 1\)/u);
  assert.match(monitorBackground, /animationDurationMs=\{15_000\}[\s\S]*restartSignal=\{restartSignal\}/u);
  assert.match(monitorBackground, /reducedMotion=\{reduced\}/u);
  assert.match(monitorBackground, /rotationSpeed=\{motionLevel === "soft" \? 0\.2 : motionLevel === "vivid" \? 0\.42 : 0\.3\}/u);
  assert.match(lightPillar, /from "three"/u);
  assert.match(lightPillar, /new IntersectionObserver/u);
  assert.match(lightPillar, /new ResizeObserver/u);
  assert.match(lightPillar, /document\.hidden/u);
  assert.match(lightPillar, /animatedForMs >= finiteAnimationDuration[\s\S]*dataset\.animationComplete = "true"[\s\S]*dataset\.running = "false"[\s\S]*return/u);
  assert.match(lightPillar, /const intensityRef = React\.useRef\(intensity\)[\s\S]*const intensityUpdateRef = React\.useRef[\s\S]*const rotationSpeedRef = React\.useRef\(rotationSpeed\)/u);
  assert.match(lightPillar, /restartRef\.current = \(\) => \{[\s\S]*animatedForMs = 0[\s\S]*animationComplete = false[\s\S]*syncAnimation\(\)/u);
  assert.match(lightPillar, /intensityUpdateRef\.current\?\.\(intensity\)[\s\S]*intensityUpdateRef\.current = \(nextIntensity\)[\s\S]*if \(!running\) render\(\)/u);
  assert.match(lightPillar, /uIntensity: \{ value: intensityRef\.current \}[\s\S]*rotationSpeedRef\.current[\s\S]*uIntensity\.value = intensityRef\.current/u);
  assert.match(lightPillar, /\}, \[animationDurationMs, bottomColor, glowAmount, interactive, noiseIntensity, pillarHeight, pillarRotation, pillarWidth, quality, reducedMotion, topColor, webGLSupported\]\)/u);
  assert.match(lightPillar, /forceContextLoss/u);
  assert.match(css, /\.command-monitor-visual \{[\s\S]*position: absolute;[\s\S]*pointer-events: none;[\s\S]*\.command-monitor-workspace > \.command-main \{ position: relative; z-index: 1; \}/u);
  assert.match(screenplayRuntime, /deriveCurrentBatchPresentation/u);
  assert.match(app, /useWorkbenchAssetCompletion/u);
  assert.match(destinations, /initialSurface=\{destination === "trash" \? "trash" : "gallery"\}/u);
  assert.match(app, /destination === "monitor"[\s\S]*command-monitor-workspace/u);
  assert.match(destinations, /presentation="workspace"/u);
  assert.match(destinations, /destination === "prompt"[\s\S]*embedded/u);
  assert.match(sidebar, /监听[\s\S]*Prompt Studio[\s\S]*回收站/u);
  assert.doesNotMatch(sidebar, /id: "gallery"/u);
  assert.match(app, /command-asset-workspace-action[\s\S]*出图队列检查编辑[\s\S]*openDestination\("gallery"\)[\s\S]*图库/u);
  assert.match(sidebar, /项目文件夹[\s\S]*输出文件夹/u);
  assert.match(sidebar, /command-sidebar-brand min-w-0 overflow-hidden whitespace-nowrap[\s\S]*Asset production/u);
  assert.match(sidebar, /<m\.aside[\s\S]*width: expanded \? 260 : 64[\s\S]*transition=\{transition\}/u);
  assert.match(sidebar, /role="tree"[\s\S]*role="treeitem"[\s\S]*role="group"/u);
  assert.doesNotMatch(sidebar, /multi\.selectGroup\(group\)/u);
  assert.match(sidebar, /onClick=\{\(\) => \{ if \(!expanded\)[^\n]*openNode\(group\.seriesId\)[^\n]*else toggle\(group\.seriesId\)/u);
  assert.match(sidebar, /className="season-drawer" data-open=\{open\} inert=\{!open\} aria-hidden=\{!open\}/u);
  assert.match(css, /\.season-drawer \{[^}]*grid-template-rows: 0fr;[^}]*transition: grid-template-rows/u);
  assert.match(css, /\.season-drawer\[data-open="true"\] \{[^}]*grid-template-rows: 1fr/u);
  assert.match(css, /\.season-tree-row \{[^}]*display: flex;[^}]*min-width: 0/u);
  assert.match(css, /\.season-count \{[^}]*flex: 0 0 auto;[^}]*white-space: nowrap/u);
  assert.match(sidebar, /onDoubleClick=\{\(\) => \{[\s\S]*manualLayout\.current = true[\s\S]*setExpanded\(true\)/u);
  assert.doesNotMatch(sidebar, /command-project-flyout|AnimatePresence/u);
  assert.match(css, /command-sidebar\[data-expanded="false"\] \.command-project-button\.is-selected \{[^}]*background: transparent/u);
  assert.match(css, /\.command-pill-label \{[^}]*justify-self: center[^}]*margin-left: 0/u);
  assert.match(app, /onDirectory=\{\(projectId, kind\)[\s\S]*workspaceAdapter\.openProjectDirectory\(\{ projectId, kind \}\)/u);
  assert.match(sidebar, /accept="\.txt,\.md,\.docx"/u);
  assert.match(sidebar, /toggle\(group\.seriesId\)[\s\S]*seasonLabel\(season\)/u);
  assert.match(css, /\.command-project-list \{[^}]*flex: 1 1 0;[^}]*overflow-y: auto;/u);
  assert.match(css, /\.command-project-list \{[^}]*grid-auto-rows: max-content;/u);
  const footer = sidebar.slice(sidebar.indexOf('<div className="command-sidebar-footer">'));
  assert.match(footer, /label="新建空白项目"[\s\S]*导入剧本并新建项目/u);
  assert.doesNotMatch(footer, /deleteAction|destructive|删除/u);
  assert.match(sidebar, /command-project-actions[\s\S]*重命名当前项目[\s\S]*deleteAction/u);
  assert.match(dashboard, /五类资产总量与已完成数量[\s\S]*对比/u);
  assert.match(dashboard, /useState<ChartLayout>\("horizontal"\)/u);
  assert.match(dashboard, /const VERTICAL_PILL_HEIGHT_SCALE = 125/u);
  assert.match(dashboard, /const HORIZONTAL_PILL_WIDTH_SCALE = 110/u);
  assert.match(dashboard, /totalScale \* VERTICAL_PILL_HEIGHT_SCALE/u);
  assert.match(dashboard, /totalScale \* HORIZONTAL_PILL_WIDTH_SCALE/u);
  assert.match(dashboard, /<div className="command-pill-chart" data-layout=\{layout\}/u);
  assert.match(css, /\.command-pill-bar \{[^}]*transition: height 820ms/u);
  assert.doesNotMatch(css, /\.command-pill-bar \{[^}]*transition: width 820ms[^}]*height 820ms/u);
  assert.match(css, /command-pill-chart\[data-layout="horizontal"\] \.command-pill-bar \{[^}]*height: 12px[^}]*transition: width 820ms/u);
  assert.match(css, /command-pill-chart\[data-layout="horizontal"\][^}]*height: 160px/u);
  assert.match(css, /command-pill-chart\[data-layout="horizontal"\] \.command-pill-group \{ transform: translateX\(-38px\)/u);
  assert.match(css, /command-pill-chart\[data-layout="horizontal"\] \.command-pill-gridlines span:first-child \{ visibility: hidden/u);
  assert.match(css, /\.command-pill-chart \{[^}]*padding: 34px 12px 0/u);
  assert.match(css, /\.command-pill-gridlines \{[^}]*top: 36px[^}]*bottom: 2px/u);
  assert.match(css, /command-pill-chart\[data-layout="vertical"\] \.command-pill-gridlines span:last-child \{ visibility: hidden/u);
  assert.match(css, /\.command-pill-group \{[^}]*grid-template-columns: minmax\(0,36px\)/u);
  assert.match(css, /\.command-pill-group:hover,[\s\S]*\.command-pill-group:focus-visible \{ z-index: 10/u);
  assert.match(css, /command-pill-chart\[data-layout="vertical"\] \.command-pill-group \{ transform: translateY\(2px\)/u);
  assert.match(css, /command-pill-chart\[data-layout="horizontal"\] \.command-pill-group \{[^}]*grid-template: 1fr \/ 68px minmax\(0,1fr\)/u);
  assert.match(css, /command-pill-chart\[data-layout="horizontal"\] \.command-pill-label \{[^}]*grid-column: 1[^}]*justify-content: flex-end/u);
  assert.match(dashboard, /总资产完成度/u);
  assert.match(app, /assetCompletion\.resolvedProjectId !== activeProjectId[\s\S]*\? "loading"/u);
  assert.match(dashboard, /previousProjectIdRef[\s\S]*projectChanged \? 0 : animatedPercentRef\.current/u);
  assert.match(dashboard, /if \(projectChanged\)[\s\S]*setHasDisplayedValue\(false\)[\s\S]*if \(!ready\) return/u);
  assert.doesNotMatch(dashboard, /if \(!ready\) \{[\s\S]{0,160}setAnimatedPercent\(0\)/u);
  assert.match(dashboard, /const duration = 720[\s\S]*requestAnimationFrame\(tick\)/u);
  assert.match(dashboard, /Math\.max\(0, Math\.min\(1, \(now - startedAt\) \/ duration\)\)/u);
  assert.match(dashboard, /document\.addEventListener\("visibilitychange"[\s\S]*document\.removeEventListener\("visibilitychange"/u);
  assert.match(dashboard, /reducedMotion \|\| from === to \|\| document\.hidden/u);
  assert.match(dashboard, /当前批次进度/u);
  assert.match(pipeline, /grid-cols-6/u);
  assert.match(pipeline, /stageInteractionDisabled\(stage, \{ projectBusy, busyAction \}\)/u);
  assert.match(stageCard, /disabled=\{!activeProjectAvailable \|\| interactionDisabled\}/u);
  assert.match(stageCard, /isSettled && "is-settled"/u);
  assert.match(css, /\.command-stage-card::after \{[^}]*position: absolute[^}]*z-index: 1[^}]*border: 1px solid[^}]*content: ""[^}]*opacity: 0/u);
  assert.match(css, /\.command-stage-card > \* \{ position: relative; z-index: 2/u);
  assert.match(css, /\.command-stage-card:not\(:disabled\):hover/u);
  assert.match(css, /\.command-stage-card:disabled \{[^}]*transition: none/u);
  assert.match(pipeline, /taskRunning \? pause : nextEntry\?\.activate \?\? start/u);
  assert.match(runtime, /onWheel[\s\S]*onKeyDown[\s\S]*onPointerDown[\s\S]*onPointerMove/u);
  assert.match(runtime, /思考等级/u);
  assert.match(runtime, /处理速度[\s\S]*路/u);
  assert.match(inspector, /Codex 运行时与任务日志/u);
  assert.match(app, /const \[inspectorOpen, setInspectorOpen\] = React\.useState\(false\)/u);
  assert.match(inspector, /command-inspector-log[\s\S]*command-log/u);
  assert.match(css, /\.command-inspector \{ position: absolute; inset: 0 0 0 auto;[\s\S]*display: flex;[\s\S]*flex-direction: column;/u);
  assert.match(css, /\.command-inspector-toggle \{ position: absolute;/u);
  assert.match(css, /@media \(max-width: 967px\) \{[\s\S]*\.command-asset-grid/u);
  assert.match(css, /\.command-import-project \{[\s\S]*min-height 300ms cubic-bezier\(\.22, 1, \.36, 1\)[\s\S]*padding 300ms cubic-bezier\(\.22, 1, \.36, 1\)/u);
  assert.match(css, /\.command-generation-dock-target[\s\S]*grid-template-columns: 42px minmax\(0, 1fr\) 42px/u);
  assert.match(css, /\.command-generation-dock-target[\s\S]*box-shadow: 0 16px 42px rgba\(0,0,0,\.4\)[\s\S]*font-size: 12px;[\s\S]*font-weight: 600;[\s\S]*letter-spacing: -\.01em;/u);
  assert.match(css, /\.command-root \.command-generation-dock-trigger \{[\s\S]*font-size: 12px;[\s\S]*font-weight: 600;/u);
  assert.match(css, /\.command-generation-dock\[data-handoff="true"\][\s\S]*transition: none !important/u);
  assert.match(css, /\.command-main \{[^}]*padding: 16px 16px 74px;[^}]*overflow-y: auto;/u);
  assert.match(css, /\.command-generation-dock-root \{[\s\S]*position: absolute;[\s\S]*bottom: 16px;[\s\S]*pointer-events: none;/u);
  assert.doesNotMatch(css, /\.command-generation-dock-root \{[^}]*border-top:/u);
  assert.doesNotMatch(app, /<WorkbenchStatusBar|<CodexStatusCard|<AssetOverview/u);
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
  const adapters = await read('src/ui/services/application-adapters.ts');
  const adapterFacade = await read('src/ui/features/workbench/workbench-adapters.ts');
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
  const projectDialogs = await read('src/ui/features/workbench/workbench-project-dialogs.tsx');
  const statusBar = await read('src/ui/features/workbench/workbench-status-bar.tsx');
  const taskActivity = await read('src/ui/features/workbench/workbench-task-activity.tsx');
  const commandInspector = await read('src/ui/features/workbench/workbench-command-inspector.tsx');
  const codexController = await read('src/ui/features/workbench/use-workbench-codex.ts');
  const projectController = await read('src/ui/features/workbench/use-workbench-projects.ts');
  const pipelineActions = await read('src/ui/features/workbench/use-workbench-pipeline-actions.ts');
  const stageTimings = await read('src/ui/features/workbench/use-workbench-stage-timings.ts');
  const taskController = await read('src/ui/features/workbench/use-workbench-tasks.ts');
  const pendingAssets = await read('src/ui/features/workbench/use-workbench-pending-assets.tsx');

  assert.match(app, /<WorkbenchCommandSidebar/u);
  assert.match(app, /<WorkbenchAssetDashboard/u);
  assert.match(app, /<WorkbenchPipelineOverview/u);
  assert.match(app, /<WorkbenchProjectDialogs/u);
  assert.match(app, /<WorkbenchCommandInspector/u);
  assert.match(app, /useWorkbenchCodex\(\{/u);
  assert.match(app, /useWorkbenchProjects\(\{/u);
  assert.match(app, /useWorkbenchPipelineActions\(\{/u);
  assert.match(app, /useWorkbenchStageTimings\(\{/u);
  assert.match(app, /useWorkbenchTasks\(\{/u);
  assert.doesNotMatch(app, /<Dialog open=|<AlertDialog open=|<Progress|id="active-task-log"|Codex SDK 授权状态检测|title="项目任务"|saveStageTimingsWithRetry|stageTimingSaveQueues|workspaceAdapter\.listProjects|controlAdapter\.createProject|controlAdapter\.getTask|controlAdapter\.listTasks/u);
  assert.match(pipelineOverview, /export function WorkbenchPipelineOverview/u);
  assert.match(stageContextMenu, /createPortal[\s\S]*className="[^"]*fixed z-\[100\][\s\S]*document\.body/u);
  assert.match(projectDialogs, /export function WorkbenchProjectDialogs/u);
  assert.match(statusBar, /export function WorkbenchStatusBar[\s\S]*export function CodexStatusCard/u);
  assert.match(taskActivity, /export function WorkbenchTaskActivity/u);
  assert.match(codexController, /export function useWorkbenchCodex[\s\S]*codexStatusAdapter\.startLogin\(\)[\s\S]*codexRuntimeConfigAdapter\.update/u);
  assert.match(codexController, /document\.visibilityState === "hidden" \? 15_000 : 5_000/u);
  assert.match(codexController, /checkStatus\(\{ quiet: true, rediscover: false \}\)[\s\S]*addEventListener\("visibilitychange"[\s\S]*removeEventListener\("visibilitychange"/u);
  assert.match(commandInspector, /\{!checking && <div className="command-auth-actions">[\s\S]*重新检测 Codex Desktop/u);
  assert.doesNotMatch(commandInspector, /!checking && !connected/u);
  assert.doesNotMatch(codexController, /AgentChat|agentChat|agent-chat|Agent 对话|Agent 操作建议/u);
  assert.match(projectController, /export function useWorkbenchProjects[\s\S]*workspaceAdapter\.listProjects\(\)[\s\S]*controlAdapter\.createProject/u);
  assert.match(projectController, /selectionIntent[\s\S]*intent !== selectionIntent\.current/u);
  assert.match(pipelineActions, /export function useWorkbenchPipelineActions[\s\S]*controlAdapter\.startTask[\s\S]*resumesAfterDesktopRestart/u);
  assert.doesNotMatch(projectController, /if \(!activeProjectId\) \{[\s\S]{0,180}if \(drawerOpen\) return/u);
  assert.match(app, /useWorkbenchPendingAssets\(\{[\s\S]{0,200}count: pendingAssetCount, ready: pendingAssetsReady/u);
  assert.match(pendingAssets, /if \(!activeProjectId \|\| drawerOpen\) return[\s\S]{0,260}count === 0/u);
  assert.match(stageTimings, /export function useWorkbenchStageTimings[\s\S]*createStageTimingSaveCoordinator[\s\S]*checkpointStageTimingModel/u);
  assert.doesNotMatch(stageTimings, /\b(?:clockNow|setClockNow)\b|window\.setInterval/u);
  assert.equal((stageTimings.match(/createStageTimingClock\(\)/gu) ?? []).length, 1);
  assert.match(stageTimings, /dynamic \? stageTimingDisplay\.getSnapshot\(\) : 0/u);
  assert.match(stageTimings, /nowMs - lastCheckpointAt >= CHECKPOINT_INTERVAL_MS[\s\S]{0,160}checkpointAll\(nowMs\)/u);
  assert.match(app, /<WorkbenchPipelineOverview[\s\S]{0,1400}stageTimingDisplay,/u);
  assert.equal((`${statusBar}\n${pipelineOverview}`.match(/useProjectStageTimingDisplay\(/gu) ?? []).length, 2);
  assert.match(taskController, /export function useWorkbenchTasks[\s\S]*taskRevisionByProject[\s\S]*watchTaskWithRecovery[\s\S]*controlAdapter\.getTask[\s\S]*controlAdapter\.listTasks/u);
  assert.match(adapters, /export const workspaceAdapter = new ProjectWorkspaceAdapter\(\)[\s\S]*export const galleryAdapter/u);
  assert.match(adapterFacade, /^export \* from ['"]@\/services\/application-adapters['"]\s*$/u);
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

test('pipeline keeps six stages in one row and preserves timing and stage actions', async () => {
  const app = await readWorkbenchSource();
  const stageCard = await read('src/ui/features/workbench/workbench-stage-card.tsx');
  const screenplayPanel = await readScreenplayPipelineSource();
  const descriptors = await read('src/shared/pipeline-stage-descriptors.mjs');
  assert.match(app, /PIPELINE_STAGE_DESCRIPTORS/u);
  assert.match(descriptors, /label: '剧本切分'/u);
  assert.match(descriptors, /label: '资产提取与消解'/u);
  assert.match(app, /剧本分析 - 第 \$\{currentAnalysisEpisode\} 集分析中/u);
  assert.match(app, /analysisStage\.currentEpisode/u);
  assert.match(app, /当前阶段：制作说明生成中/u);
  assert.match(app, /正在处理：/u);
  assert.match(app, /grid grid-cols-3 gap-\[10px\] lg:grid-cols-6/u);
  assert.match(descriptors, /label: '核验'/u);
  assert.match(descriptors, /label: '资产出图'/u);
  assert.match(app, /isRunning[\s\S]*IntersectingRings/u);
  assert.match(app, /stage\.state === "complete"[\s\S]*此阶段已完成/u);
  assert.doesNotMatch(app, /尚未导入内部剧本。|可导入剧本启动完整流程/u);
  assert.doesNotMatch(stageCard, /WorkbenchStageContextMenu|onContextMenu|打开外部资产表注册|Excel 制表注册|注册 \/ 更新/u);
  assert.match(app, /onExternalWorkbook=\{openExternalAssetWorkbookPicker\}/u);
  assert.doesNotMatch(app, /animate-ping/u);
  assert.doesNotMatch(app, /indicatorClassName=\{activePipelineStage/u);
  assert.match(screenplayPanel, /runPipeline = async \(\) => \{[\s\S]*readyForWorkbench\(\)\) return stopAtWorkbench\(\)/u);
  assert.doesNotMatch(screenplayPanel, /finishWhenUnblocked|sealScreenplayReview|finishScreenplayPipeline/u);
  assert.match(screenplayPanel, /startOrContinue[\s\S]*await runPipeline\(\)/u);
  assert.match(screenplayPanel, /stageId === "analysis"[\s\S]*readyForWorkbench\(\)\) return stopAtWorkbench\(\)/u);
  assert.match(screenplayPanel, /\["world-overview", "asset-visual-specs", "excel"\]\.includes\(stageId\)[\s\S]*return stopAtWorkbench\(\)/u);
  assert.match(screenplayPanel, /if \(completionRecoveryRequired\) return recover\(\)/u);
  assert.match(screenplayPanel, /if \(productionPublication\) return stopAtWorkbench\(\)/u);
  assert.match(screenplayPanel, /visibleAssets = assets\.filter/u);
});

test('Prompt Studio includes saved derivation presets while the monitor dock owns batch execution', async () => {
  const ui = await readUiSource();
  const drawer = await read('src/ui/features/prompt-studio/prompt-studio-drawer.tsx');
  const generationDock = await read('src/ui/features/workbench/workbench-generation-dock.tsx');
  const generationTransition = await read('src/ui/features/workbench/workbench-genie-transition.ts');
  const generationBatchWorkspace = await read('src/ui/features/workbench/workbench-generation-batch-workspace.tsx');
  const segmentedFilter = await read('src/ui/components/ui/segmented-filter.tsx');
  const generationWorkspace = await read('src/ui/features/generation/generation-workspace.tsx');
  const generationController = await read('src/ui/features/generation/use-generation-studio.ts');
  const generationActions = await read('src/ui/features/generation/controls/use-generation-actions.ts');
  const builtinWorkspace = await read('src/ui/features/generation/configuration/builtin-generation-workspace.tsx');
  const referenceCardArc = await read('src/ui/components/ui/reference-card-arc.tsx');
  const toolbar = await read('src/ui/features/generation/controls/generation-toolbar.tsx');
  const backendSelector = await read('src/ui/features/generation/backends/generation-backend-selector.tsx');
  const apiController = await read('src/ui/features/generation/backends/use-api-generation.ts');
  const apiStatus = await read('src/ui/features/generation/backends/use-api-batch-status.ts');
  const generationDockStyles = await read('src/ui/features/workbench/workbench-generation-batch-workspace.css');
  const assetDashboard = await read('src/ui/features/workbench/workbench-asset-dashboard.tsx');

  assert.doesNotMatch(generationWorkspace, /根据资产表建立批量队列|buildQueueFromAssetTable|type="file"/u);
  assert.match(generationWorkspace, /GenerationToolbar/u);
  assert.doesNotMatch(generationWorkspace, /registerExternalAssetWorkbook/u);

  for (const text of [
    '基础提示词',
    '路由分支',
    '单项检查',
    '用制作说明测试分支',
    '开始智能判断',
    '开发调试：模拟 Agent 回执',
    '智能判断任务详情',
    '最终提示词变化',
    '校验解析'
  ]) assert.match(ui, new RegExp(text, 'u'));

  assert.match(drawer, /SegmentedFilter[\s\S]*ariaLabel="Prompt Studio 工作区"/u);
  assert.match(drawer, /studio-control-theme/u);
  assert.match(drawer, /基础提示词[\s\S]*路由分支[\s\S]*单项检查/u);
  assert.doesNotMatch(drawer, /本次批量|LazyGenerationWorkspace|GenerationWorkspace/u);
  assert.match(drawer, /pointer-events-none absolute inset-x-0 top-3[\s\S]*SegmentedFilter/u);
  assert.doesNotMatch(drawer, /grid-rows-\[4rem_minmax\(0,1fr\)\]/u);
  assert.doesNotMatch(drawer, /开发者调试版|WandSparkles|border-b border-white\/6 bg-\[#0d0e0e\]/u);
  assert.match(segmentedFilter, /animate=\{\{ x: indicator\.left, width: indicator\.width \}\}/u);
  assert.match(segmentedFilter, /type: "spring", bounce: 0\.2, duration: 0\.35/u);
  assert.equal((drawer.match(/React\.lazy\(/gu) ?? []).length, 4);
  assert.match(drawer, /value: "derivation-presets", label: "衍生预设"/u);
  for (const entry of [
    '@/features/prompt-studio/templates/template-studio',
    '@/features/prompt-studio/routes/route-studio',
    '@/features/prompt-studio/validation/validation-studio',
    '@/features/prompt-studio/presets/derivation-presets-studio'
  ]) assert.match(drawer, new RegExp(`import\\("${entry.replaceAll('/', '\\/')}"\\)`, 'u'));
  assert.match(drawer, /<React\.Suspense fallback=\{<FeaturePageSkeleton \/>\}>/u);
  assert.match(generationDock, /配置出图设置/u);
  assert.match(generationDock, /import\("@\/features\/workbench\/workbench-generation-batch-workspace"\)/u);
  assert.match(generationDock, /runWorkbenchGenieTransition\(\{[\s\S]*keepSourceHidden: true,[\s\S]*phase: "restore",[\s\S]*source,[\s\S]*targetRect/u);
  assert.match(generationDock, /setAttribute\("data-handoff", "true"\)[\s\S]*dataset\.open !== "false"[\s\S]*removeAttribute\("data-handoff"\)/u);
  assert.match(generationDock, /<button[\s\S]*command-generation-dock-target[\s\S]*data-visible=\{!open \|\| transitionPhase !== "idle"[\s\S]*data-interactive=\{!open && transitionPhase === "idle"[\s\S]*onClick=\{requestOpen\}/u);
  assert.match(generationDock, /aria-hidden=\{!open\}[\s\S]*inert=\{!open\}/u);
  assert.doesNotMatch(generationDock, /targetRef\.current\?\.setAttribute\("data-visible"/u);
  assert.match(generationDock, /availableHeight = Math\.max\(280, window\.innerHeight - 32\)[\s\S]*Math\.min\(640, availableHeight\)/u);
  assert.match(generationDock, /pointerdown[\s\S]*requestClose\(\)/u);
  assert.match(generationDock, /aria-expanded=\{open\}/u);
  assert.match(generationTransition, /initialRect\.bottom[\s\S]*\(finalRect\.bottom - initialRect\.bottom\) \* verticalProgress/u);
  assert.match(generationTransition, /paint\(progress\)[\s\S]*requestAnimationFrame\(\(\) => settle\(\)\)/u);
  assert.match(generationBatchWorkspace, /createGenerationPromptSource/u);
  assert.match(generationBatchWorkspace, /<GenerationWorkspace \{\.\.\.props\} promptSource=\{promptSource\} \/>/u);

  assert.match(generationWorkspace, /const studio = useGenerationStudio/u);
  assert.match(generationWorkspace, /<GenerationToolbar/u);
  assert.match(generationWorkspace, /<BuiltinGenerationWorkspace/u);
  assert.match(generationWorkspace, /<ApiGenerationWorkspace/u);
  assert.doesNotMatch(generationWorkspace, /ScrollArea/u);
  assert.doesNotMatch(generationWorkspace, /React\.useEffect|generationBatchAdapter|generationImagegenAdapter/u);
  assert.match(generationController, /useGenerationConfiguration/u);
  assert.match(generationController, /useReferenceLibrary/u);
  assert.match(generationController, /useGenerationActions/u);
  assert.match(generationController, /useBuiltinGenerationRun/u);
  assert.match(generationController, /useApiGeneration/u);

  assert.match(builtinWorkspace, /type="file"[^>]*multiple[^>]*onChange=\{\(event\) => void references\.uploadReferences/u);
  assert.match(builtinWorkspace, /id: "__upload-reference__"[\s\S]*upload: true/u);
  assert.match(builtinWorkspace, /<ReferenceCardArc[\s\S]*onDropFiles=\{\(files\) => void references\.uploadReferences\(files\)\}[\s\S]*onUpload/u);
  assert.match(builtinWorkspace, /generation-sheet-strip[\s\S]*SHEETS\.map/u);
  assert.match(builtinWorkspace, /showCancelPendingRebuild[\s\S]*cancelPendingRebuildDisabled[\s\S]*actions\.cancelPendingRebuild\(\)[\s\S]*取消自动重建/u);
  assert.match(generationActions, /const cancelPendingRebuild = React\.useCallback[\s\S]*phase !== "cancelling_rebuild"[\s\S]*canCancelPendingRebuild !== true[\s\S]*generationRunAdapter\.cancelPendingRebuild\(\{ projectId \}\)[\s\S]*旧任务仍会继续安全收尾[\s\S]*runStatus\.refresh\(\)/u);
  const cancelPendingRebuildAction = generationActions.match(/const cancelPendingRebuild = React\.useCallback([\s\S]*?)\n  \}, \[notify, projectId, runStatus\]\)/u)?.[1] ?? '';
  assert.doesNotMatch(cancelPendingRebuildAction, /dispatch\(|start\(|reclassifyAndBuildFinalQueue|saveBatch/u);
  assert.doesNotMatch(builtinWorkspace, /暂无已上传参考图|generation-reference-showcase|点击选择或拖入多张参考图/u);
  assert.match(referenceCardArc, /onDropFiles\?\.\(event\.dataTransfer\.files\)/u);
  assert.match(referenceCardArc, /aria-label="继续添加参考图"/u);
  assert.match(referenceCardArc, /pageCount[\s\S]*查看上一组参考图[\s\S]*查看下一组参考图/u);
  assert.doesNotMatch(referenceCardArc, /items\.slice\(-5\)/u);
  assert.doesNotMatch(referenceCardArc, /Trash2|预览/u);
  assert.match(referenceCardArc, /onRemoveItem[\s\S]*删除参考图/u);
  assert.doesNotMatch(builtinWorkspace, /files\?\.\[0\]/u);
  assert.doesNotMatch(builtinWorkspace, /GenerationProgress|TaskProgressCard/u);
  assert.match(toolbar, /<GenerationBackendSelector backend=\{backend\} onBackendChange=\{onBackendChange\} stacked \/>/u);
  assert.match(toolbar, /generation-config-list/u);
  assert.match(toolbar, /generation-config-list[\s\S]*\{runtimeControls\}[\s\S]*出图窗口/u);
  assert.match(generationDockStyles, /\.generation-dock-runtime \.command-wheel-combo \{[\s\S]*width: 88px;[\s\S]*align-items: center;[\s\S]*justify-content: center;[\s\S]*border-radius: 999px;/u);
  assert.match(generationDockStyles, /\.generation-dock-runtime \.command-concurrency \{[\s\S]*display: flex;[\s\S]*width: 86px;[\s\S]*align-items: center;[\s\S]*justify-content: center;/u);
  assert.match(toolbar, /暂停任务/u);
  assert.match(toolbar, /formatCount\(runStatus\?\.counts\?\.pending\)\} 待处理/u);
  assert.match(assetDashboard, /batch\.progress\.mode === "determinate"[\s\S]*aria-label="当前批次进度"/u);
  assert.match(toolbar, /role="status" aria-live="polite"/u);
  assert.doesNotMatch(toolbar, /title=\{statusTitle\}/u);
  assert.doesNotMatch(toolbar, /取消本次派发|重新尝试接管|回收卡住会话/u);
  assert.match(backendSelector, /onValueChange=\{changeBackend\}/u);
  assert.match(backendSelector, /username\.trim\(\) !== "admin" \|\| password !== "123"/u);
  assert.match(backendSelector, /验证 Infinite Canvas API 使用权限/u);

  const sharedBackend = await read('src/ui/features/generation/backends/use-generation-backend-config.ts');
  assert.match(sharedBackend, /https:\/\/canvas\.dopamine\.video/u);
  assert.match(apiController, /useGenerationBackendConfig/u);
  assert.match(apiController, /await sharedConfiguration\.connectCatalog\(\)/u);
  assert.match(apiController, /window\.kaDesktopBridge\?\.startApiBatch/u);
  assert.match(apiController, /Infinite Canvas API 批量出图已受理，正在跟踪执行结果/u);
  assert.match(apiStatus, /getApiBatchStatus/u);
  assert.match(apiStatus, /notifyTerminal: false/u);
  assert.match(apiStatus, /let outageReported = false[\s\S]*failures > 5 && !outageReported[\s\S]*正在继续重连/u);
  assert.doesNotMatch(ui, /API 后端界面已保留|正式 API 任务桥尚未接入|id="api-key"|id="api-endpoint"/u);
});

test('prompt fields remain one continuous document with one aligned value start', async () => {
  const fields = await read('src/ui/features/prompt-studio/fields/prompt-field-list.tsx');
  const physicsDock = await read('src/ui/components/ui/physics-dock.tsx');
  const aiDecisionPill = await read('src/ui/features/prompt-studio/fields/ai-decision-pill.tsx');
  const cascade = await read('src/ui/features/prompt-studio/templates/template-cascade-selector.tsx');
  const templateStudio = await read('src/ui/features/prompt-studio/templates/template-studio.tsx');
  const templateState = await read('src/ui/features/prompt-studio/templates/use-template-studio.ts');
  const batchConfiguration = await read('src/ui/features/generation/configuration/batch-configuration.mjs');
  const select = await read('src/ui/components/ui/select.tsx');
  const styles = await read('src/ui/styles/globals.css');

  assert.match(fields, /onReorder\?: \(fromIndex: number, toIndex: number\) => void/u);
  assert.doesNotMatch(fields, /\bGripVertical\b/u);
  assert.match(fields, /grid min-w-0 grid-cols-\[minmax\(6\.5rem,8rem\)_minmax\(0,1fr\)\].*sm:grid-cols-\[10\.5rem_minmax\(0,1fr\)\]/u);
  assert.match(fields, /self-stretch items-center/u);
  assert.match(fields, /grid-cols-\[minmax\(0,1fr\)_auto\].*items-center gap-2/u);
  assert.match(fields, /pr-4 font-semibold text-primary/u);
  assert.match(fields, /text-center/u);
  assert.match(fields, /aria-hidden="true" className="shrink-0">:<\/span>/u);
  assert.match(fields, /col-start-3 whitespace-nowrap text-center">AI 判断/u);
  assert.match(fields, /<AiDecisionPill[\s\S]*checked=\{agentDecisionActive\}[\s\S]*onCheckedChange/u);
  assert.match(fields, /mb-1 grid min-w-0[\s\S]*col-start-3 whitespace-nowrap text-center/u);
  assert.match(fields, /flex self-stretch items-center justify-center/u);
  assert.match(fields, /_7\.5rem_2rem/u);
  assert.doesNotMatch(fields, /6\.75rem/u);
  assert.match(aiDecisionPill, /role="radiogroup"[\s\S]*role="radio"[\s\S]*aria-checked=\{selected\}/u);
  assert.match(aiDecisionPill, /animate=\{\{ x: checked \? "100%" : "0%" \}\}/u);
  assert.doesNotMatch(fields, /<Bot|AI 判断\{agentPlaceholders/u);
  assert.doesNotMatch(fields, /border-b/u);
  assert.match(batchConfiguration, /const merged = await promptSource\.mergeTemplateFields\([\s\S]*formalFields: resolved\.promptFields/u);
  assert.match(templateState, /setDraftFields\(normalizeTemplateFieldOrder\(resolved\.promptFields, saved\?\.promptFields\)\)/u);
  assert.match(templateStudio, /description=\{`当前配置：\$\{styleLabel\(style\)\} - \$\{assetLabel\(asset\)\} - \$\{referenceLabel\(referenceMode\)\}`\}/u);
  assert.match(templateStudio, /const requestSelectionChange = \(next: TemplateCascadeValue\)[\s\S]*if \(hasUnsavedChanges\)[\s\S]*setPendingSelection\(next\)[\s\S]*return false[\s\S]*setSelection\(next\)/u);
  assert.match(templateStudio, /<TemplateCascadeSelector[\s\S]*value=\{\{ asset, referenceMode, style \}\}[\s\S]*onChange=\{requestSelectionChange\}/u);
  assert.match(templateStudio, /open=\{pendingSelection !== null\}[\s\S]*当前字段有未保存修改[\s\S]*放弃修改并切换/u);
  assert.match(cascade, /const accepted = onChange\(next\)[\s\S]*accepted === false[\s\S]*setDraft\(value\)[\s\S]*setOpen\(false\)[\s\S]*setDraft\(next\)[\s\S]*if \(group\.id === "referenceMode"\)/u);
  assert.equal((cascade.match(/onChange\(next\)/gu) ?? []).length, 1);
  assert.doesNotMatch(templateStudio, /<Label[^>]*>制作风格|<Label[^>]*>资产类型|<Label[^>]*>参考图方式/u);
  assert.match(templateStudio, /<PromptFieldList[\s\S]*physicsDockMotion[\s\S]*onReorder=\{reorderField\}/u);
  assert.match(templateStudio, /className="flex min-h-0 flex-1 flex-col"[\s\S]*containerClassName="prompt-template-inner min-h-0 flex-1 overflow-x-hidden overflow-y-auto/u);
  assert.match(templateStudio, /className="flex h-full items-start justify-center px-4 pt-\[4\.1875rem\] pb-3"/u);
  assert.doesNotMatch(templateStudio, /paddingTop:|100dvh/u);
  assert.match(templateStudio, /className="command-panel prompt-template-panel mx-auto h-full w-full max-w-6xl gap-2 !p-3/u);
  assert.match(templateStudio, /<CardHeader className="gap-2 px-0 pb-0">/u);
  assert.match(templateStudio, /items-center justify-between gap-2/u);
  assert.match(templateStudio, /<CardContent className="flex min-h-0 flex-1 flex-col gap-2 px-0">/u);
  assert.match(templateStudio, /className="flex flex-wrap justify-end gap-2"/u);
  assert.doesNotMatch(templateStudio, /<CardHeader className="space-y-4|command-panel[^"]*gap-3|justify-end gap-2 pt-1/u);
  assert.match(templateStudio, /<details className="prompt-template-inner/u);
  assert.match(templateStudio, /containerClassName="prompt-template-inner/u);
  assert.match(styles, /\.prompt-template-panel \{ border-radius: 20px; \}[\s\S]*\.prompt-template-panel \.prompt-template-inner \{ border-radius: 16px; \}/u);
  assert.doesNotMatch(templateStudio, /max-h-\[47\.3125rem\]/u);
  assert.match(fields, /<PhysicsDockMotionRow[\s\S]*pointerY=\{pointerY\}/u);
  assert.match(physicsDock, /useMotionValue[\s\S]*useSpring[\s\S]*useTransform/u);
  assert.match(physicsDock, /event\.clientY/u);
  assert.match(physicsDock, /\[1, 1\.006, 1\.022, 1\.006, 1\]/u);
  assert.match(physicsDock, /\[0, 2, 7, 2, 0\]/u);
  assert.match(physicsDock, /useReducedMotion/u);
  assert.match(cascade, /风格[\s\S]*类型[\s\S]*参考方式/u);
  assert.match(cascade, /role="menuitemradio"[\s\S]*aria-checked=\{selected\}/u);
  assert.match(select, /select-value\]\]:truncate/u);
});

test('monitor exposes four peer import targets with zero-JS sibling blur', async () => {
  const app = await read('src/ui/features/workbench/workbench-app.tsx');
  const quickImports = await read('src/ui/features/workbench/use-workbench-quick-imports.tsx');
  const destinationSurfaces = await read('src/ui/features/workbench/workbench-destination-surfaces.tsx');
  const galleryDialog = await read('src/ui/features/gallery/gallery-dialog.tsx');
  const galleryImportDialog = await read('src/ui/features/gallery/gallery-import-dialog.tsx');
  const importFocus = await read('src/ui/features/workbench/workbench-import-focus.tsx');
  const primitives = await read('src/ui/features/workbench/workbench-primitives.tsx');
  const promptDrawer = await read('src/ui/features/prompt-studio/prompt-studio-drawer.tsx');
  const derivationStudio = await read('src/ui/features/prompt-studio/presets/derivation-presets-studio.tsx');
  const presetImportRequest = await read('src/ui/features/prompt-studio/presets/use-preset-import-request.ts');
  const shell = await read('src/ui/features/workbench/workbench-shell.tsx');
  const styles = await read('src/ui/styles/globals.css');

  assert.match(importFocus, /aria-label="快速导入"/u);
  assert.match(importFocus, /command-import-focus-lead">导入<\/span>[\s\S]*>外部资产表<\/Button>[\s\S]*>预设<\/Button>[\s\S]*>图片<\/Button>/u);
  assert.match(importFocus, /command-import-focus-line[\s\S]*command-import-focus-line/u);
  assert.doesNotMatch(importFocus, /<section|<h2|command-panel|useState|onMouseEnter|onMouseLeave/u);
  assert.doesNotMatch(importFocus, />外部资产表，|>预设，|onImport/u);
  assert.match(styles, /\.command-import-focus-group:has\(\.command-import-focus-target:hover\) \.command-import-focus-target:not\(:hover\)[\s\S]*filter: blur\(3px\)/u);
  assert.match(app, /onExternalWorkbook=\{openExternalAssetWorkbookPicker\}/u);
  assert.match(quickImports, /openPresetImportPicker:[\s\S]{0,100}presetInputRef\.current\?\.click\(\)/u);
  assert.match(quickImports, /handlePresetSelection[\s\S]{0,520}setStudioOpen\(true, "derivation-presets", destinationButtonRefs\.current\.get\("prompt"\) \?\? null\)[\s\S]{0,160}setPresetImportRequest/u);
  assert.match(quickImports, /openImageImportPicker:[\s\S]{0,100}imageInputRef\.current\?\.click\(\)/u);
  assert.match(quickImports, /handleImageSelection[\s\S]{0,320}openDestination\("gallery"\)[\s\S]{0,160}setImageImportRequest\(\{[^}]*projectId: activeProjectId/u);
  assert.match(quickImports, /accept="\.json,application\/json"[\s\S]*onChange=\{handlePresetSelection\}/u);
  assert.match(quickImports, /accept="\.png,\.jpg,\.jpeg,\.bmp,\.webp,[^"]+"[\s\S]*onChange=\{handleImageSelection\}/u);
  assert.match(destinationSurfaces, /imageImportRequest=\{imageImportRequest\}/u);
  assert.match(destinationSurfaces, /presetImportRequest=\{presetImportRequest\}/u);
  assert.match(shell, /setStudioOpen = React\.useCallback\(\([\s\S]{0,180}returnFocusTarget\?: HTMLElement \| null/u);
  assert.match(shell, /isVisibleFocusTarget[\s\S]*button:not\(:disabled\)[\s\S]*resolveDrawerReturnFocus[\s\S]*\.command-logo/u);
  assert.match(promptDrawer, /if \(!open \|\| !presetImportRequest\) return[\s\S]{0,280}current\["derivation-presets"\][\s\S]{0,220}setTab\("derivation-presets"\)/u);
  assert.match(promptDrawer, /canConsumePresetImportRequest\(persistenceStatus\.kind\)[\s\S]*presetImportRequest=\{consumablePresetImportRequest\}[\s\S]*onPresetImportRequestHandled=\{onPresetImportRequestHandled\}/u);
  assert.match(derivationStudio, /usePresetImportRequest\(\{/u);
  assert.match(presetImportRequest, /importArtifacts\(request\.files, "preset"\)\.then\([\s\S]*mountedRef\.current[\s\S]*onHandled\?\.\(request\.id\)/u);
  assert.match(galleryDialog, /imageImportRequest\?\.projectId !== projectId[\s\S]*setImportOpen\(true\)/u);
  assert.match(galleryImportDialog, /addFiles\(fileSelectionRequest\.files\)[\s\S]*onFileSelectionRequestHandled/u);
  assert.match(app, /<WorkbenchPipelineOverview[\s\S]*<WorkbenchImportFocus[\s\S]*<\/main>/u);
  assert.match(styles, /\.command-import-focus-group \{[\s\S]*display: grid;[\s\S]*justify-self: center;/u);
  assert.doesNotMatch(styles, /\.command-import-focus-group \{[^}]*position: absolute;/u);
  assert.match(styles, /\.command-import-focus-lead \{ color: var\(--command-muted\); \}/u);
  assert.match(styles, /\.command-import-focus-group \.command-import-focus-target \{[\s\S]*color: #fff;[\s\S]*opacity: 1;/u);
  assert.match(styles, /\.command-import-focus-target:hover,[\s\S]*color: #fff;[\s\S]*opacity: 1;/u);
  assert.match(styles, /\.command-import-focus-line:last-child \{ justify-content: center; \}/u);
  assert.match(styles, /font-family: "Segoe UI Variable", "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif;[\s\S]*font-size: clamp\(2\.15rem, 2\.6vw, 2\.65rem\);/u);
  assert.match(app, /<WorkbenchProjectHeading projectName=\{multi\.title\} \/>/u);
  assert.match(primitives, /className="command-workspace-project-title"[\s\S]*aria-live="polite"[\s\S]*\{displayName\}/u);
  assert.match(styles, /\.command-workspace-project-title \{[\s\S]*font-size: clamp\(2\.5rem, 3vw, 3\.15rem\);[\s\S]*font-weight: 800;[\s\S]*letter-spacing: -\.04em;/u);
  assert.match(styles, /\.command-workspace-project-title \{[\s\S]*font-family: "Segoe UI Variable", "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif;/u);
});

test('prompt field rows use long-press sorting while fixed routing fields stay anchored', async () => {
  const fields = await read('src/ui/features/prompt-studio/fields/prompt-field-list.tsx');
  const fieldDrag = await read('src/ui/features/prompt-studio/fields/use-prompt-field-drag.ts');
  const templateStudio = await read('src/ui/features/prompt-studio/templates/template-studio.tsx');
  const templateState = await read('src/ui/features/prompt-studio/templates/use-template-studio.ts');
  const fieldOrder = await read('src/ui/features/prompt-studio/fields/template-field-order.mjs');
  const physicsDock = await read('src/ui/components/ui/physics-dock.tsx');

  assert.match(templateState, /from "@\/features\/prompt-studio\/fields\/template-field-order\.mjs"/u);
  assert.match(fieldOrder, /const TEMPLATE_FIELD_REORDER_LOCKED_LABELS = new Set\(\["use case", "asset type"\]\)/u);
  assert.match(fieldOrder, /const TEMPLATE_FIELD_REORDER_LOCKED_ORDER = \["use case", "asset type"\]/u);
  assert.match(fieldOrder, /export function templateFieldReorderIsLocked\(field\) \{[\s\S]*TEMPLATE_FIELD_REORDER_LOCKED_LABELS\.has\(String\(field\?\.label \|\| ""\)\.trim\(\)\.toLocaleLowerCase\("en-US"\)\)/u);
  assert.match(templateStudio, /onReorder=\{reorderField\}[\s\S]*isReorderLocked=\{isReorderLocked\}/u);
  assert.match(fieldOrder, /export function reorderTemplateFields\(fields, fromIndex, toIndex\) \{[\s\S]*crossesLockedField[\s\S]*templateFieldReorderIsLocked\(fields\[fromIndex\]\) \|\| crossesLockedField/u);
  assert.match(templateState, /isReorderLocked: templateFieldReorderIsLocked/u);
  assert.match(fieldOrder, /const movableFields = orderedFields\.filter\(\(field\) => !templateFieldReorderIsLocked\(field\)\)[\s\S]*const lockedFields = TEMPLATE_FIELD_REORDER_LOCKED_ORDER[\s\S]*\.map\(\(lockedLabel\) => orderedFields\.find\(\(field\) => \([\s\S]*\.toLocaleLowerCase\("en-US"\) === lockedLabel[\s\S]*\.filter\(Boolean\)[\s\S]*return \[\.\.\.lockedFields, \.\.\.movableFields\]/u);
  assert.doesNotMatch(fieldOrder, /formalIndex|anchoredFields\.splice/u);
  assert.match(templateStudio, /title="基础字段编辑"/u);
  assert.doesNotMatch(templateStudio, /sticky bottom-0|grid-rows-\[4rem/u);
  assert.match(templateStudio, /physicsDockMotion/u);
  assert.match(physicsDock, /changes only transform values/u);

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

test('AI judgment pill writes the internal contract directly without a dialog', async () => {
  const fields = await read('src/ui/features/prompt-studio/fields/prompt-field-list.tsx');
  const decisionPill = await read('src/ui/features/prompt-studio/fields/ai-decision-pill.tsx');

  assert.match(fields, /DEFAULT_AGENT_PLACEHOLDER/u);
  assert.match(fields, /if \(checked\) \{[\s\S]*onChange\(index, DEFAULT_AGENT_PLACEHOLDER\)/u);
  assert.match(fields, /onChange\(index, removeAgentPlaceholders\(field\.value, agentPlaceholders\)\)/u);
  assert.match(decisionPill, /\["ArrowLeft", "ArrowRight", "Home", "End"\]/u);
  assert.doesNotMatch(fields, /PromptFieldAgentDialog|agentEditor|setAgentEditor|<Dialog|onCloseAutoFocus/u);
  assert.doesNotMatch(decisionPill, /aria-haspopup|aria-controls|dialogId|expanded/u);
});

test('Prompt Studio configuration actions preserve the requested Amicro interactions', async () => {
  const templateStudio = await read('src/ui/features/prompt-studio/templates/template-studio.tsx');
  const customFieldDialog = await read('src/ui/features/prompt-studio/templates/template-custom-field-dialog.tsx');
  const actionButton = await read('src/ui/components/ui/animated-action-button.tsx');

  assert.match(templateStudio, /<Badge[\s\S]*<TemplateCustomFieldDialog[\s\S]*<TemplateCascadeSelector/u);
  assert.doesNotMatch(templateStudio, /justify-end[\s\S]*<TemplateCustomFieldDialog[\s\S]*label="恢复默认配置"/u);
  assert.match(customFieldDialog, /<DialogTrigger asChild>[\s\S]*icon=\{Pen\}[\s\S]*hoverIcon=\{Check\}[\s\S]*label="添加字段"/u);
  assert.match(templateStudio, /label="恢复默认配置"[\s\S]*onClick=\{restoreFormal\}/u);
  assert.match(templateStudio, /icon=\{Copy\}[\s\S]*hoverIcon=\{Check\}[\s\S]*label="复制当前字段"/u);
  assert.match(templateStudio, /icon=\{Download\}[\s\S]*hoverIcon=\{Check\}[\s\S]*label="保存当前配置"/u);
  assert.match(actionButton, /interaction === "rotate"[\s\S]*rotate: active \? 180 : 0/u);
  assert.match(actionButton, /stiffness: 400, damping: 25/u);
  assert.match(actionButton, /<AnimatePresence mode="popLayout" initial=\{false\}>/u);
  assert.match(actionButton, /stiffness: 600, damping: 25/u);
  assert.match(actionButton, /import \* as m from "motion\/react-m"/u);
  assert.doesNotMatch(actionButton, /from "framer-motion"|import \{ motion \}/u);
});

test('project management buttons animate on hover before their dialogs open', async () => {
  const sidebar = await read('src/ui/features/workbench/workbench-command-sidebar.tsx');
  const sidebarAction = await read('src/ui/features/workbench/sidebar-project-action.tsx');
  const actionButton = await read('src/ui/components/ui/animated-action-button.tsx');
  const fieldList = await read('src/ui/features/prompt-studio/fields/prompt-field-list.tsx');

  assert.match(sidebarAction, /const \[isHovered, setIsHovered\] = React\.useState\(false\)/u);
  assert.match(sidebarAction, /onMouseEnter=\{\(\) => setIsHovered\(true\)\}/u);
  assert.match(sidebarAction, /onMouseLeave=\{\(\) => setIsHovered\(false\)\}/u);
  assert.match(sidebarAction, /whileHover=\{disabled \? undefined : \{ scale: 1\.02 \}\}/u);
  assert.match(sidebarAction, /animate=\{\{ rotate: active \? 45 : 0 \}\}/u);
  assert.match(sidebarAction, /animate=\{\{ y: active \? -18 : 0 \}\}/u);
  assert.match(sidebar, /icon=\{Cloud\}[\s\S]*hoverIcon=\{CloudUpload\}[\s\S]*hoverIconClassName="!text-blue-400"[\s\S]*label="新建空白项目"/u);
  assert.match(sidebar, /interaction="shake"[\s\S]*label="删除当前项目"/u);
  assert.match(sidebar, /className="command-import-project"[\s\S]*command-import-icon[\s\S]*<Plus/u);
  assert.match(actionButton, /interaction === "shake"[\s\S]*y: \[0, -2, 0, -2, 0\][\s\S]*rotate: \[0, -10, 10, -10, 0\]/u);
  assert.match(actionButton, /iconOnly && "size-8 h-8 w-8 px-0"/u);
  assert.match(actionButton, /iconOnly \? "sr-only"/u);
  assert.match(fieldList, /iconOnly[\s\S]*interaction="shake"[\s\S]*icon=\{Trash2\}[\s\S]*iconClassName="!text-red-400"/u);
  assert.doesNotMatch(fieldList, /<AnimatedActionButton\s+destructive[\s\S]*删除自定义字段/u);
  assert.doesNotMatch(fieldList, /label="删除字段"/u);
  assert.doesNotMatch(sidebar, /onPointerDown=|releaseTimer|setPressed/u);
});

test('route preset and branch exchange uses desktop save and atomic multi-file conflict review', async () => {
  const app = await readUiSource();
  const routeSource = await readComponentSource('RouteStudio');
  const routeDialogs = await read('src/ui/features/prompt-studio/routes/route-studio-dialogs.tsx');
  const derivationStudio = await read('src/ui/features/prompt-studio/presets/derivation-presets-studio.tsx');
  const routeImportPlanner = await read('src/ui/features/prompt-studio/presets/route-import-planner.ts');
  const portablePresetPlanner = await read('src/ui/services/portable-preset-import/planner.mjs');
  const routePresetImportOperation = await read('src/ui/services/route-preset-import-operation.mjs');
  const routePresetActions = await read('src/ui/features/prompt-studio/presets/use-route-preset-actions.ts');
  const routeController = await read('src/ui/features/prompt-studio/routes/use-route-studio.ts');
  const promptDrawer = await read('src/ui/features/prompt-studio/prompt-studio-drawer.tsx');
  const presetStateHook = await read('src/ui/features/prompt-studio/presets/use-prompt-preset-state.ts');
  const generationBatchWorkspace = await read('src/ui/features/workbench/workbench-generation-batch-workspace.tsx');
  const routePresetsPanel = await read('src/ui/features/prompt-studio/presets/route-presets-panel.tsx');
  const routeModuleList = await read('src/ui/features/prompt-studio/routes/route-module-list.tsx');
  const routeModuleSettings = await read('src/ui/features/prompt-studio/routes/route-module-settings.tsx');
  const routeOperations = await read('src/ui/features/prompt-studio/routes/route-operations-workspace.tsx');
  const routeScopeCascade = await read('src/ui/features/prompt-studio/routes/route-scope-cascade-selector.tsx');
  const templateController = await read('src/ui/features/prompt-studio/templates/use-template-studio.ts');

  assert.match(app, /saveJsonFile\?:/u);
  assert.match(app, /await nativeSave\(\{ suggestedName: safeFilename, jsonText \}\)/u);
  assert.match(app, /await downloadJson/u);
  assert.match(app, />新建预设</u);
  assert.match(app, /已新建独立预设/u);
  assert.match(app, /templates: activePreset\.templates/u);
  assert.match(app, /decodePortablePresetFiles/u);
  assert.match(app, /readTemplateDraft\([\s\S]*requested\.templates/u);
  assert.match(app, /withTemplateDraft\(activePreset\.templates/u);
  assert.match(app, /导入分支（可多选）/u);
  assert.match(app, /type="file" accept="\.json" multiple/u);
  assert.match(portablePresetPlanner, /所选文件中有不同版本/u);
  assert.match(app, /所选文件中有 \$\{distinctVersions\.length\} 个版本/u);
  assert.match(app, /相同并跳过/u);
  assert.match(app, /取消则整批不写入/u);
  assert.match(routePresetImportOperation, /modules: \[\.\.\.new Map\(\[[\s\S]{0,160}\.\.\.preset\.modules,[\s\S]{0,80}\.\.\.incoming\.modules/u);
  assert.match(routeSource, /<RouteStudioDialogs studio=\{dialogStudio\} \/>/u);
  assert.match(derivationStudio, /<RoutePresetsPanel studio=\{presetsPanelStudio\} \/>/u);
  assert.match(routeSource, /<RouteModuleList[\s\S]*studio=\{moduleListStudio\}[\s\S]*\/>/u);
  assert.match(routeSource, /<RouteModuleSettings module=\{module\} commitModule=\{commitModule\} \/>/u);
  assert.match(routeSource, /<RouteOperationsWorkspace/u);
  assert.match(routeSource, /<RouteClassificationWorkspace/u);
  assert.ok(routeSource.indexOf('<RouteModuleSettings') < routeSource.indexOf('<RouteOperationsWorkspace'));
  assert.match(routeSource, /relative h-full min-h-0 overflow-hidden/u);
  assert.match(routeSource, /grid-cols-\[232px_minmax\(0,1fr\)\][^"]*pt-\[4\.1875rem\] pb-3/u);
  assert.match(routeSource, /aria-label="当前路由分支工作区"/u);
  assert.match(routeSource, /aria-label="当前路由分支工作区" className="min-w-0 overflow-hidden"/u);
  assert.doesNotMatch(routeSource, /aria-label="当前路由分支工作区"[^>]*rounded-\[20px\][^>]*border[^>]*bg-/u);
  assert.match(routeSource, /<RouteModuleList[\s\S]*onEnableCurrentBranch=\{\(\) => void saveFormal\(\)\}/u);
  assert.match(routeModuleList, /<Button size="sm" className="w-full"[\s\S]*启用当前分支<\/Button>/u);
  assert.match(routeSource, /aria-label="当前分支管理操作" className="absolute top-3 right-3[\s\S]*aria-label="复制当前分支来改"[\s\S]*aria-label="导出当前分支"[\s\S]*aria-label="删除当前分支"/u);
  assert.match(routeSource, /hidden 2xl:inline/u);
  assert.doesNotMatch(routeSource, /唯一编号：\{module\.id\}|<h3 className="text-base font-semibold">\{module\.displayName\}/u);
  assert.doesNotMatch(routeSource, /校验分支|写入正式提示词库|sticky bottom-0/u);
  assert.doesNotMatch(routeSource, /RoutePresetsPanel|presetsPanelStudio/u);
  assert.match(routePresetsPanel, /<aside aria-label="整套预设边栏"[\s\S]*overflow-y-auto[\s\S]*导出当前预设/u);
  assert.doesNotMatch(routePresetsPanel, /presetsOpen|absolute inset-x-0 bottom/u);
  assert.doesNotMatch(routePresetsPanel, />路由预设</u);
  assert.match(routeModuleList, /aria-label="路由分支边栏"[\s\S]*rounded-\[20px\]/u);
  assert.match(routeModuleSettings, /command-panel gap-2 rounded-\[13px\] py-3 shadow-none/u);
  assert.match(routeModuleSettings, /grid gap-2 px-3 lg:grid-cols-12/u);
  assert.match(routeModuleSettings, /SectionHeading[\s\S]*action=\{<RouteScopeCascadeSelector className="shrink-0"[\s\S]*lg:col-span-4[\s\S]*lg:col-span-8[\s\S]*lg:col-span-12/u);
  assert.match(routeModuleSettings, /<Label className="text-xs">命中条件<\/Label><Input aria-label="分支使用条件"/u);
  assert.doesNotMatch(routeModuleSettings, /<Checkbox|<Label>资产类型<\/Label>|<Label>适用风格<\/Label>|<Label>参考图方式<\/Label>/u);
  assert.match(routeScopeCascade, /styles[\s\S]*assets[\s\S]*referenceModes/u);
  assert.match(routeScopeCascade, /role="dialog"[\s\S]*role="checkbox"[\s\S]*aria-checked=\{selected\}/u);
  assert.match(routeScopeCascade, /if \(active && selected\.length === 1\) return/u);
  assert.match(routeScopeCascade, /\[groupId\]: active \? selected\.filter[\s\S]*:\s*\[\.\.\.selected, itemId\]/u);
  assert.match(routeScopeCascade, /onChange\(\{[\s\S]*\.\.\.value[\s\S]*\[groupId\]/u);
  assert.match(routeScopeCascade, /inline-flex h-10 w-fit max-w-full/u);
  assert.doesNotMatch(routeScopeCascade, /min-h-14 w-full|min-w-\[42rem\]/u);
  assert.match(routeOperations, /grid min-h-\[30rem\] gap-3 xl:grid-cols-\[minmax\(0,1\.15fr\)_minmax\(22rem,0\.85fr\)\]/u);
  assert.match(routeOperations, /rows=\{7\}[\s\S]*min-h-40/u);
  assert.match(routeOperations, /min-h-\[22rem\] flex-1/u);
  assert.match(routeDialogs, /export function RouteStudioDialogs/u);
  assert.doesNotMatch(routeSource, /<AlertDialog/u);
  assert.doesNotMatch(routeSource, /<Dialog open=/u);
  assert.doesNotMatch(routeSource, /id="route-presets-panel"/u);
  assert.doesNotMatch(routeSource, /formalModuleIds\.has\(entry\.id\)/u);
  assert.match(routeSource, /const controller = useRouteStudio\(\{[\s\S]*active,[\s\S]*notify,[\s\S]*\}\)/u);
  assert.match(routeController, /const presetActions = useRoutePresetActions/u);
  assert.match(routeController, /const classificationStudio = useRouteClassification/u);
  assert.doesNotMatch(routeController, /scopeFilteredModules/u);
  assert.match(routeController, /if \(!query\) return modules/u);
  assert.doesNotMatch(routeSource, /React\.useState|React\.useEffect|catalogAdapter\.|routeAdminAdapter\./u);
  assert.match(routePresetActions, /const snapshot = importStateRef\.current!\.snapshot\(\)/u);
  assert.match(routePresetActions, /prepareRoutePresetImport\(\{[\s\S]{0,240}planRouteImport,[\s\S]{0,120}snapshot,/u);
  assert.match(routePresetImportOperation, /const batch = await planRouteImport\(\{[\s\S]{0,180}presets: snapshotPresets/u);
  assert.match(routePresetImportOperation, /isCurrent\(snapshot\.generation\)/u);
  assert.match(routeImportPlanner, /targetPresetId: presetPlan\?\.preferredPresetId \?\? null/u);
  assert.match(routePresetImportOperation, /preferredPresetId: incoming\.targetPresetId/u);
  assert.match(routePresetImportOperation, /protectedPresetIds: incoming\.protectedPresetIds/u);
  assert.match(routePresetImportOperation, /selectedPresetId = projected\.selectedPresetId/u);
  assert.match(routePresetImportOperation, /restoresPresetSelection/u);
  assert.match(routePresetImportOperation, /commitPortablePresetImport/u);
  assert.match(routePresetActions, /setSelectedModuleId\(selectedModule\?\.id \?\? null\)/u);
  assert.match(routePresetActions, /setModule\(selectedModule\)/u);
  assert.match(routeImportPlanner, /planPortablePresetImport/u);
  assert.match(routeImportPlanner, /function planBranchImports/u);
  assert.match(promptDrawer, /usePromptPresetState\(\)/u);
  assert.match(generationBatchWorkspace, /usePromptPresetSnapshot\(props\.active\)/u);
  assert.match(generationBatchWorkspace, /const presetReady = persistenceStatus\.kind === "saved"/u);
  assert.match(generationBatchWorkspace, /inert=\{!presetReady\}/u);
  assert.doesNotMatch(generationBatchWorkspace, /usePromptPresetState\(\)|setPresets|setActivePresetId/u);
  assert.doesNotMatch(promptDrawer, /localStorage|promptPresetStateAdapter/u);
  assert.match(presetStateHook, /promptPresetStateAdapter\.load\(\)/u);
  assert.match(presetStateHook, /promptPresetStateAdapter\.save\(/u);
  assert.match(presetStateHook, /export function usePromptPresetSnapshot[\s\S]*配置出图设置不会写回预设/u);
  assert.match(presetStateHook, /usePromptPresetSnapshot\(active = true\)[\s\S]*useLayoutEffect[\s\S]*\[active, loadAttempt\]/u);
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
  assert.doesNotMatch(app, /内部占位符|普通文字和空值仍按固定配置处理/u);
  assert.match(app, /agentDecisionTags/u);
  assert.match(app, /保存当前配置/u);
  assert.match(app, /function RouteFieldPreview/u);
  assert.match(app, /点击字段查看详情/u);
  assert.match(app, /group-open:rotate-90/u);
});

test('Infinite Canvas keeps both batch modes and shares explicit authenticated model selection', async () => {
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
  const sharedBackend = await read('src/ui/features/generation/backends/use-generation-backend-config.ts');
  assert.match(sharedBackend, /generation-backend\$\{suffix\}/u);
  assert.match(sharedBackend, /request\(projectId, 'POST',[\s\S]*password: prior\.draft\.password \}, '\/connect'\)/u);
  assert.match(sharedBackend, /!next\.catalog \|\| !next\.modelId \|\| !next\.remoteProjectId/u);
  assert.doesNotMatch(sharedBackend, /models\[0\]/u);
  assert.match(app, /<Button[^>]*onClick=\{\(\) => void connectCatalog\(\)\}[^>]*>[\s\S]*?连接账号/u);
  assert.match(app, /window\.kaDesktopBridge\?\.startApiBatch/u);
  assert.match(runnerSource, /使用文件夹中的图片批量重绘/u);
  assert.match(runnerSource, /开始 API 批量出图/u);
  assert.match(runnerSource, /-Uri "\$baseUrl\/api\/v1\/models" `\s+-Headers \$headers/u);
  assert.match(runnerSource, /\$connectButton\.PerformClick\(\)/u);
  assert.match(runnerSource, /\$parsedWorkers = 0[\s\S]*?TryParse\([^\n]+\[ref\]\$parsedWorkers\)/u);
  assert.match(runner, /无限画板 API 启动失败/u);
});

test('Prompt Studio swaps the workspace while keeping the project sidebar mounted', async () => {
  const app = await readWorkbenchAndStudioSource();
  const openStart = app.indexOf('const setStudioOpen');
  const openSource = app.slice(openStart, app.indexOf('React.useEffect', openStart));

  assert.match(app, /"closed" \| "opening" \| "open" \| "closing"/u);
  assert.match(app, /drawerMounted/u);
  assert.match(app, /prompt-studio-stage command-destination-surface/u);
  assert.match(app, /setStudioOpen\(true, "templates"\)/u);
  assert.match(openSource, /setDrawerOpen\(true\)/u);
  assert.match(openSource, /setDrawerOpen\(false\)/u);
  assert.doesNotMatch(openSource, /setStudioDrawerOpen|queueNativeStudioStage/u);
  assert.match(app, /id="prompt-studio-drawer"/u);
  assert.match(app, /role=\{embedded \? "region" : "dialog"\}/u);
  assert.match(app, /aria-modal=\{embedded \? false : open\}/u);
  assert.doesNotMatch(app, /event\.key === "Tab" && drawerOpen/u);
  assert.match(app, /setDestination\("monitor"\)/u);
  assert.match(app, /drawerOpen && destination !== "prompt"/u);
  assert.match(app, /!drawerOpen && destination === "prompt"/u);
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
  assert.match(drawer, /value: "derivation-presets", label: "衍生预设"/u);
  assert.doesNotMatch(drawer, /GenerationWorkspace|value="batch"/u);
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
