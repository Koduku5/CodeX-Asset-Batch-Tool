import * as React from "react"
import { AlertTriangle, LoaderCircle, RotateCcw, X } from "lucide-react"

import { Button } from "@/components/ui/button"
import type { FileSelectionRequest, Notify } from "@/lib/app-types"
import { cn } from "@/lib/utils"

export type PromptStudioDrawerProps = {
  className?: string
  open: boolean
  projectName: string | null
  tab: string
  setTab: (tab: string) => void
  notify: Notify
  onClose: () => void
  embedded?: boolean
  presetImportRequest?: FileSelectionRequest | null
  onPresetImportRequestHandled?: (requestId: number) => void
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

export function PromptStudioLoadingStage({ className, embedded = false, open }: { className: string; embedded?: boolean; open: boolean }) {
  const loadingStageRef = React.useRef<HTMLElement>(null)

  React.useLayoutEffect(() => {
    if (open && !embedded) loadingStageRef.current?.focus()
  }, [embedded, open])

  return (
    <aside
      ref={loadingStageRef}
      id="prompt-studio-drawer"
      role={embedded ? "region" : "dialog"}
      aria-modal={embedded ? false : open}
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

type PromptStudioErrorBoundaryProps = {
  children: React.ReactNode
  className: string
  embedded?: boolean
  onClose: () => void
  open: boolean
  resetKey: string
}

type PromptStudioErrorBoundaryState = {
  error: Error | null
}

export class PromptStudioErrorBoundary extends React.Component<
  PromptStudioErrorBoundaryProps,
  PromptStudioErrorBoundaryState
> {
  state: PromptStudioErrorBoundaryState = { error: null }

  static getDerivedStateFromError(error: unknown): PromptStudioErrorBoundaryState {
    return {
      error: error instanceof Error ? error : new Error("Prompt Studio 渲染失败"),
    }
  }

  componentDidUpdate(previous: PromptStudioErrorBoundaryProps) {
    if (this.state.error && previous.resetKey !== this.props.resetKey) {
      this.setState({ error: null })
    }
  }

  private retry = () => {
    this.setState({ error: null })
  }

  render() {
    if (!this.state.error) return this.props.children

    const { className, embedded = false, onClose, open } = this.props
    return (
      <aside
        id="prompt-studio-drawer"
        role={embedded ? "region" : "dialog"}
        aria-modal={embedded ? false : open}
        aria-hidden={!open}
        data-open={open ? "true" : "false"}
        inert={!open}
        aria-label="Prompt Studio 加载失败"
        tabIndex={-1}
        className={cn("grid min-w-0 place-items-center overflow-hidden bg-background p-6 outline-none", className)}
      >
        <div role="alert" className="w-full max-w-lg rounded-xl border border-destructive/35 bg-card p-5 shadow-panel">
          <div className="flex items-start gap-3">
            <AlertTriangle className="mt-0.5 size-5 shrink-0 text-destructive" aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <h2 className="text-sm font-semibold">Prompt Studio 暂时无法显示</h2>
              <p className="mt-1 text-xs leading-5 text-muted-foreground">
                当前监听页和项目数据仍然保留。可以重试加载，或先返回监听页查看开发者日志。
              </p>
            </div>
          </div>
          <div className="mt-4 flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={onClose}><X />返回监听页</Button>
            <Button type="button" onClick={this.retry}><RotateCcw />重试加载</Button>
          </div>
        </div>
      </aside>
    )
  }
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
