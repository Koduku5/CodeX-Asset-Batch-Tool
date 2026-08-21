import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import test from "node:test"

const projectRoot = process.cwd()
const read = (relativePath) => readFile(join(projectRoot, relativePath), "utf8")

test("workbench loads Prompt Studio only on demand and exposes an intent prefetch", async () => {
  const [app, shell, summary, loader] = await Promise.all([
    read("src/ui/features/workbench/workbench-app.tsx"),
    read("src/ui/features/workbench/workbench-shell.tsx"),
    read("src/ui/features/workbench/workbench-project-summary.tsx"),
    read("src/ui/features/prompt-studio/prompt-studio-loader.tsx"),
  ])

  assert.doesNotMatch(app, /from ["']@\/features\/prompt-studio\/prompt-studio-drawer["']/u)
  assert.match(app, /<PromptStudioErrorBoundary[\s\S]*<React\.Suspense[\s\S]*<LazyPromptStudioDrawer/u)
  assert.match(app, /<React\.Suspense[\s\S]*<LazyPromptStudioDrawer/u)
  assert.match(loader, /PromptStudioLoadingStage[\s\S]*id="prompt-studio-drawer"/u)
  assert.match(loader, /export class PromptStudioErrorBoundary[\s\S]*getDerivedStateFromError/u)
  assert.match(loader, /Prompt Studio 暂时无法显示/u)
  assert.match(loader, /当前监听页和项目数据仍然保留/u)
  assert.match(loader, /id="prompt-studio-drawer"[\s\S]{0,220}data-open=\{open \? "true" : "false"\}/u)
  assert.doesNotMatch(shell, /setTimeout\([\s\S]{0,120}setDrawerMounted\(true\)/u)
  assert.match(shell, /if \(open\)[\s\S]{0,180}setDrawerMounted\(true\)[\s\S]{0,80}setDrawerOpen\(true\)/u)
  assert.match(summary, /onPointerEnter=\{preloadPromptStudioDrawer\}/u)
  assert.match(summary, /onFocus=\{preloadPromptStudioDrawer\}/u)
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
    "@/features/generation/generation-workspace",
    "@/features/prompt-studio/templates/template-studio",
    "@/features/prompt-studio/routes/route-studio",
    "@/features/prompt-studio/validation/validation-studio",
  ]
  assert.equal((drawer.match(/React\.lazy\(/gu) ?? []).length, lazyEntries.length)
  for (const entry of lazyEntries) {
    assert.match(drawer, new RegExp(`import\\(["']${entry.replaceAll("/", "\\/")}["']\\)`, "u"))
  }
  assert.match(drawer, /const \[visitedTabs, setVisitedTabs\][\s\S]*setVisitedTabs\(\(current\) => current\[value\]/u)
  assert.match(drawer, /useEffect\(\(\) => \{[\s\S]{0,140}current\[tab\][\s\S]{0,80}\}, \[tab\]\)/u)
  assert.equal((drawer.match(/<TabsContent[^>]*forceMount/gu) ?? []).length, 4)
  assert.equal((drawer.match(/data-\[state=inactive\]:hidden/gu) ?? []).length, 4)
  assert.equal((drawer.match(/fallback=\{<FeaturePageSkeleton \/>\}/gu) ?? []).length, 4)
  assert.match(primitives, /export function FeaturePageSkeleton/u)
  assert.match(drawer, /active=\{open && tab === "batch"\}/u)
  assert.match(drawer, /<LazyRouteStudio active=\{open && tab === "routes"\}/u)
  assert.match(formalRegistry, /if \(active\) void refreshCatalog\(\)[\s\S]{0,100}\[active, refreshCatalog\]/u)
})
