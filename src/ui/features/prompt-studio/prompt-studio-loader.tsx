import * as React from "react"
import { LoaderCircle } from "lucide-react"

import type { JsonRecord, Notify } from "@/lib/app-types"
import { cn } from "@/lib/utils"

export type PromptStudioDrawerProps = {
  className?: string
  open: boolean
  projectId: string | null
  projectName: string | null
  activeTask: JsonRecord | null
  tab: string
  setTab: (tab: string) => void
  runTask: (action: string) => Promise<boolean>
  notify: Notify
  onClose: () => void
}

type PromptStudioDrawerModule = {
  MemoPromptStudioDrawer: React.ComponentType<PromptStudioDrawerProps>
}

let promptStudioDrawerPromise: Promise<PromptStudioDrawerModule> | null = null

export function loadPromptStudioDrawer() {
  if (!promptStudioDrawerPromise) {
    const pendingLoad = import("@/features/prompt-studio/prompt-studio-drawer")
      .then((module) => ({
        MemoPromptStudioDrawer: module.MemoPromptStudioDrawer as React.ComponentType<PromptStudioDrawerProps>,
      }))
    promptStudioDrawerPromise = pendingLoad
    void pendingLoad.catch(() => {
      if (promptStudioDrawerPromise === pendingLoad) promptStudioDrawerPromise = null
    })
  }
  return promptStudioDrawerPromise
}

export function preloadPromptStudioDrawer() {
  void loadPromptStudioDrawer().catch(() => undefined)
}

export function PromptStudioLoadingStage({ className, open }: { className: string; open: boolean }) {
  const loadingStageRef = React.useRef<HTMLElement>(null)

  React.useLayoutEffect(() => {
    if (open) loadingStageRef.current?.focus()
  }, [open])

  return (
    <aside
      ref={loadingStageRef}
      id="prompt-studio-drawer"
      role="dialog"
      aria-modal={open}
      aria-hidden={!open}
      aria-busy="true"
      data-open={open ? "true" : "false"}
      aria-label="Prompt Studio 正在载入"
      inert={!open}
      tabIndex={-1}
      className={cn("grid min-w-0 place-items-center overflow-hidden bg-background outline-none", className)}
    >
      <div className="flex items-center gap-2 rounded-lg border bg-card px-4 py-3 text-sm text-muted-foreground shadow-panel">
        <LoaderCircle className="size-4 animate-spin text-primary" aria-hidden="true" />
        <span>正在载入 Prompt Studio…</span>
      </div>
    </aside>
  )
}

export const LazyPromptStudioDrawer = React.lazy(async () => {
  const { MemoPromptStudioDrawer } = await loadPromptStudioDrawer()

  function FocusedPromptStudioDrawer(props: PromptStudioDrawerProps) {
    React.useLayoutEffect(() => {
      if (props.open) document.getElementById("prompt-studio-drawer")?.focus()
    }, [props.open])

    return <MemoPromptStudioDrawer {...props} />
  }

  return { default: FocusedPromptStudioDrawer }
})
