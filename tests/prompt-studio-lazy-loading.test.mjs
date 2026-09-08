import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import test from "node:test"

const projectRoot = process.cwd()
const read = (relativePath) => readFile(join(projectRoot, relativePath), "utf8")

test("workbench loads Prompt Studio only on demand and exposes an intent prefetch", async () => {
  const [app, destinations, shell, sidebar, loader] = await Promise.all([
    read("src/ui/features/workbench/workbench-app.tsx"),
    read("src/ui/features/workbench/workbench-destination-surfaces.tsx"),
    read("src/ui/features/workbench/workbench-shell.tsx"),
    read("src/ui/features/workbench/workbench-command-sidebar.tsx"),
    read("src/ui/features/prompt-studio/prompt-studio-loader.tsx"),
  ])

  assert.doesNotMatch(app, /from ["']@\/features\/prompt-studio\/prompt-studio-drawer["']/u)
  assert.match(destinations, /<PromptStudioErrorBoundary[\s\S]*<React\.Suspense[\s\S]*<LazyPromptStudioDrawer/u)
  assert.match(destinations, /<React\.Suspense[\s\S]*<LazyPromptStudioDrawer/u)
  assert.match(destinations, /PromptStudioLoadingStage[\s\S]*embedded/u)
  assert.match(destinations, /PromptStudioErrorBoundary[\s\S]*embedded/u)
  assert.match(loader, /PromptStudioLoadingStage[\s\S]*id="prompt-studio-drawer"/u)
  assert.match(loader, /export class PromptStudioErrorBoundary[\s\S]*getDerivedStateFromError/u)
  assert.match(loader, /Prompt Studio 暂时无法显示/u)
  assert.match(loader, /当前监听页和项目数据仍然保留/u)
  assert.match(loader, /id="prompt-studio-drawer"[\s\S]{0,220}data-open=\{open \? "true" : "false"\}/u)
  assert.doesNotMatch(shell, /setTimeout\([\s\S]{0,120}setDrawerMounted\(true\)/u)
  assert.match(shell, /const setStudioOpen = React\.useCallback\(\([\s\S]{0,180}open: boolean,[\s\S]{0,100}tab\?: string,[\s\S]{0,120}returnFocusTarget\?: HTMLElement \| null,[\s\S]*\}, \[\]\)/u)
  const openBranchStart = shell.indexOf("if (open) {")
  const openBranch = shell.slice(openBranchStart, shell.indexOf("} else {", openBranchStart))
  assert.ok(openBranchStart >= 0)
  assert.match(openBranch, /setDrawerMounted\(true\)[\s\S]*setDrawerOpen\(true\)/u)
  assert.match(sidebar, /onPointerEnter=\{item\.id === "prompt" \? preloadPromptStudioDrawer : undefined\}/u)
  assert.match(sidebar, /onFocus=\{item\.id === "prompt" \? preloadPromptStudioDrawer : undefined\}/u)
  assert.equal((loader.match(/import\(["']@\/features\/prompt-studio\/prompt-studio-drawer["']\)/gu) ?? []).length, 1)
  assert.match(loader, /promptStudioDrawerPromise[\s\S]*if \(!promptStudioDrawerPromise\)/u)
  assert.match(loader, /useLayoutEffect[\s\S]*getElementById\("prompt-studio-drawer"\)\?\.focus/u)
})

test("Prompt Studio loads each visited page once and suspends it behind a shared skeleton", async () => {
  const [drawer, primitives, formalRegistry] = await Promise.all([
    read("src/ui/features/prompt-studio/prompt-studio-drawer.tsx"),
    read("src/ui/components/ui/feature-primitives.tsx"),
    read("src/ui/features/prompt-studio/routes/use-route-formal-registry.ts"),
  ])

  const lazyEntries = [
    "@/features/prompt-studio/templates/template-studio",
    "@/features/prompt-studio/routes/route-studio",
    "@/features/prompt-studio/validation/validation-studio",
    "@/features/prompt-studio/presets/derivation-presets-studio",
  ]
  assert.equal((drawer.match(/React\.lazy\(/gu) ?? []).length, lazyEntries.length)
  for (const entry of lazyEntries) {
    assert.match(drawer, new RegExp(`import\\(["']${entry.replaceAll("/", "\\/")}["']\\)`, "u"))
  }
  assert.match(drawer, /const \[visitedTabs, setVisitedTabs\][\s\S]*setVisitedTabs\(\(current\) => current\[value\]/u)
  assert.match(drawer, /normalizedTab[\s\S]*setVisitedTabs\(\(current\) => current\[normalizedTab\]/u)
  assert.equal((drawer.match(/<TabsContent[^>]*forceMount/gu) ?? []).length, lazyEntries.length)
  assert.equal((drawer.match(/data-\[state=inactive\]:hidden/gu) ?? []).length, lazyEntries.length)
  assert.equal((drawer.match(/fallback=\{<FeaturePageSkeleton \/>\}/gu) ?? []).length, lazyEntries.length)
  assert.match(primitives, /export function FeaturePageSkeleton/u)
  assert.doesNotMatch(drawer, /本次批量|GenerationWorkspace|value="batch"/u)
  assert.match(drawer, /<LazyRouteStudio[\s\S]{0,160}active=\{open && normalizedTab === "routes"\}/u)
  assert.match(formalRegistry, /if \(active\) void refreshCatalog\(\)[\s\S]{0,100}\[active, refreshCatalog\]/u)
})

test("monitor batch settings stay behind their own lazy floating dock boundary", async () => {
  const [app, dock, genie, batchWorkspace, dashboard, stageActions] = await Promise.all([
    read("src/ui/features/workbench/workbench-app.tsx"),
    read("src/ui/features/workbench/workbench-generation-dock.tsx"),
    read("src/ui/features/workbench/workbench-genie-transition.ts"),
    read("src/ui/features/workbench/workbench-generation-batch-workspace.tsx"),
    read("src/ui/features/workbench/workbench-asset-dashboard.tsx"),
    read("src/ui/features/workbench/use-workbench-stage-card-actions.ts"),
  ])

  assert.match(app, /<WorkbenchGenerationDock[\s\S]*open=\{generationDockOpen\}/u)
  assert.match(dock, /import\("@\/features\/workbench\/workbench-generation-batch-workspace"\)/u)
  assert.match(
    dock,
    /runWorkbenchGenieTransition\(\{[\s\S]*keepSourceHidden: true,[\s\S]*phase: "collapse",[\s\S]*source,[\s\S]*targetRect,[\s\S]*\}\)/u,
  )
  assert.match(dock, /controls\.restoreSource\(\)/u)
  assert.match(dock, /capsuleLeft \+ 148[\s\S]*14, 14/u)
  assert.match(genie, /CURVE_ROWS[\s\S]*roundedFunnelPath[\s\S]*clipPath: `path/u)
  assert.match(dock, /配置出图设置/u)
  assert.match(dock, /document\.addEventListener\("pointerdown", collapseFromOutside, true\)/u)
  assert.match(dock, /<LazyGenerationBatchWorkspace[\s\S]*active=\{open\}/u)
  assert.match(batchWorkspace, /<GenerationWorkspace \{\.\.\.props\} promptSource=\{promptSource\} \/>/u)
  assert.doesNotMatch(dashboard, /开始出图|openGenerationSettings/u)
  assert.doesNotMatch(stageActions, /openGenerationSettings|setStudioOpen\(true, "batch"\)/u)
})
