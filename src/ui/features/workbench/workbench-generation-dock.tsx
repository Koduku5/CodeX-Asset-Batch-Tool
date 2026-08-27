import * as React from "react"
import { ChevronDown, LoaderCircle, SlidersHorizontal } from "lucide-react"

import { runWorkbenchGenieTransition } from "@/features/workbench/workbench-genie-transition"
import type { JsonRecord, Notify } from "@/lib/app-types"
import { cn } from "@/lib/utils"

type GenerationBatchWorkspaceModule = typeof import("@/features/workbench/workbench-generation-batch-workspace")

let generationBatchWorkspacePromise: Promise<GenerationBatchWorkspaceModule> | null = null

function loadGenerationBatchWorkspace() {
  if (!generationBatchWorkspacePromise) {
    const pendingLoad = import("@/features/workbench/workbench-generation-batch-workspace")
    generationBatchWorkspacePromise = pendingLoad
    void pendingLoad.catch(() => {
      if (generationBatchWorkspacePromise === pendingLoad) generationBatchWorkspacePromise = null
    })
  }
  return generationBatchWorkspacePromise
}

export function preloadGenerationBatchWorkspace() {
  void loadGenerationBatchWorkspace().catch(() => undefined)
}

const LazyGenerationBatchWorkspace = React.lazy(async () => {
  const { WorkbenchGenerationBatchWorkspace } = await loadGenerationBatchWorkspace()
  return { default: WorkbenchGenerationBatchWorkspace }
})

export function WorkbenchGenerationDock({
  activeTask,
  disabled,
  inspectorOpen,
  notify,
  onOpenChange,
  open,
  projectId,
  reduced,
  runtimeControls,
  runTask,
}: {
  activeTask: JsonRecord | null
  disabled: boolean
  inspectorOpen: boolean
  notify: Notify
  onOpenChange: (open: boolean) => void
  open: boolean
  projectId: string | null
  reduced: boolean
  runtimeControls?: React.ReactNode
  runTask: (action: string) => Promise<boolean>
}) {
  const rootRef = React.useRef<HTMLDivElement>(null)
  const dockRef = React.useRef<HTMLElement>(null)
  const targetRef = React.useRef<HTMLButtonElement>(null)
  const triggerRef = React.useRef<HTMLButtonElement>(null)
  const transitionRef = React.useRef<ReturnType<typeof runWorkbenchGenieTransition> | null>(null)
  const transitionPhaseRef = React.useRef<"idle" | "opening" | "closing">("idle")
  const [visited, setVisited] = React.useState(open)
  const [expandedSize, setExpandedSize] = React.useState({ width: 1080, height: 640 })
  const [transitionPhase, setTransitionPhase] = React.useState<"idle" | "opening" | "closing">("idle")

  React.useLayoutEffect(() => {
    const measure = () => {
      const availableWidth = rootRef.current?.clientWidth ?? 960
      const availableHeight = Math.max(280, window.innerHeight - 32)
      setExpandedSize({
        width: Math.max(176, Math.min(1120, Math.round(availableWidth * 0.94))),
        height: Math.min(640, availableHeight),
      })
    }
    measure()
    const observer = new ResizeObserver(measure)
    if (rootRef.current) observer.observe(rootRef.current)
    window.addEventListener("resize", measure)
    return () => {
      observer.disconnect()
      window.removeEventListener("resize", measure)
    }
  }, [])

  React.useEffect(() => {
    if (open) setVisited(true)
  }, [open])

  const getGenieTargetRect = React.useCallback(() => {
    const rootRect = rootRef.current?.getBoundingClientRect()
    if (!rootRect) return null
    const capsuleLeft = rootRect.left + (rootRect.width - 176) / 2
    // Aim at the circular core of the capsule's right endpoint. Keeping the
    // motion target smaller than the full 42px end-cap prevents the funnel
    // from turning into a square 42px neck before it disappears into the cap.
    return new DOMRect(capsuleLeft + 148, rootRect.bottom - 28, 14, 14)
  }, [])

  const motionReduced = React.useCallback(() => reduced
    || window.matchMedia("(prefers-reduced-motion: reduce)").matches, [reduced])

  const requestOpen = React.useCallback(() => {
    if (disabled || open || transitionPhaseRef.current !== "idle") return
    setVisited(true)
    if (motionReduced()) {
      onOpenChange(true)
      return
    }
    transitionPhaseRef.current = "opening"
    setTransitionPhase("opening")
    onOpenChange(true)
  }, [disabled, motionReduced, onOpenChange, open])

  const requestClose = React.useCallback((returnFocus = false) => {
    if (!open || transitionPhaseRef.current !== "idle") return
    const source = dockRef.current
    const targetRect = getGenieTargetRect()
    const focusTrigger = () => {
      if (returnFocus) window.requestAnimationFrame(() => targetRef.current?.focus())
    }
    if (!source || !targetRect || motionReduced()) {
      onOpenChange(false)
      focusTrigger()
      return
    }

    transitionPhaseRef.current = "closing"
    setTransitionPhase("closing")
    const controls = runWorkbenchGenieTransition({
      keepSourceHidden: true,
      phase: "collapse",
      source,
      targetRect,
    })
    transitionRef.current = controls
    void controls.finished.then(() => {
      if (transitionRef.current !== controls) return
      const handoffSource = dockRef.current
      handoffSource?.setAttribute("data-handoff", "true")
      onOpenChange(false)
      const finishHandoff = (attempt = 0) => {
        if (transitionRef.current !== controls) return
        if (dockRef.current?.dataset.open !== "false" && attempt < 4) {
          window.requestAnimationFrame(() => finishHandoff(attempt + 1))
          return
        }
        controls.restoreSource()
        transitionRef.current = null
        transitionPhaseRef.current = "idle"
        setTransitionPhase("idle")
        focusTrigger()
        window.requestAnimationFrame(() => handoffSource?.removeAttribute("data-handoff"))
      }
      window.requestAnimationFrame(() => finishHandoff())
    })
  }, [getGenieTargetRect, motionReduced, onOpenChange, open])

  React.useLayoutEffect(() => {
    if (!open || transitionPhase !== "opening") return
    const source = dockRef.current
    const targetRect = getGenieTargetRect()
    if (!source || !targetRect) {
      transitionPhaseRef.current = "idle"
      setTransitionPhase("idle")
      return
    }
    const controls = runWorkbenchGenieTransition({
      keepSourceHidden: true,
      phase: "restore",
      source,
      targetRect,
    })
    transitionRef.current = controls
    void controls.finished.then(() => {
      if (transitionRef.current !== controls) return
      controls.restoreSource()
      transitionRef.current = null
      transitionPhaseRef.current = "idle"
      setTransitionPhase("idle")
    })
    return () => {
      if (transitionRef.current !== controls) return
      controls.cancel()
      transitionRef.current = null
    }
  }, [getGenieTargetRect, open, transitionPhase])

  React.useEffect(() => () => transitionRef.current?.cancel(), [])

  React.useEffect(() => {
    if (!open) return
    const collapseFromOutside = (event: PointerEvent) => {
      const target = event.target
      if (!(target instanceof Element) || dockRef.current?.contains(target)) return
      if (target.closest('[data-radix-popper-content-wrapper], [data-slot="select-content"], [role="dialog"], [role="alertdialog"]')) return
      requestClose()
    }
    document.addEventListener("pointerdown", collapseFromOutside, true)
    return () => document.removeEventListener("pointerdown", collapseFromOutside, true)
  }, [open, requestClose])

  React.useEffect(() => {
    if (!open) return
    const collapseFromEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return
      if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return
      event.preventDefault()
      requestClose(true)
    }
    window.addEventListener("keydown", collapseFromEscape)
    return () => window.removeEventListener("keydown", collapseFromEscape)
  }, [open, requestClose])

  return (
    <div ref={rootRef} className={cn("command-generation-dock-root", inspectorOpen ? "with-inspector" : "without-inspector")}>
      <button
        ref={targetRef}
        type="button"
        className="command-generation-dock-target"
        data-visible={!open || transitionPhase !== "idle" ? "true" : "false"}
        data-interactive={!open && transitionPhase === "idle" ? "true" : "false"}
        aria-label="展开配置出图设置"
        aria-hidden={open}
        tabIndex={!open && transitionPhase === "idle" ? 0 : -1}
        disabled={disabled || open || transitionPhase !== "idle"}
        onClick={requestOpen}
        onPointerEnter={preloadGenerationBatchWorkspace}
        onFocus={preloadGenerationBatchWorkspace}
      >
        <SlidersHorizontal />
        <span>配置出图设置</span>
        <ChevronDown />
      </button>
      <section
        ref={dockRef}
        id="generation-settings-dock"
        className={cn("studio-control-theme command-generation-dock", open && "is-open")}
        aria-label="出图设置"
        aria-hidden={!open}
        aria-busy={transitionPhase !== "idle"}
        inert={!open}
        data-open={open ? "true" : "false"}
        data-transition={transitionPhase}
        style={{
          borderRadius: open ? 22 : 999,
          height: open ? expandedSize.height : 42,
          width: open ? expandedSize.width : 176,
        }}
      >
        <button
          ref={triggerRef}
          type="button"
          className="command-generation-dock-trigger"
          aria-controls="generation-settings-dock-content"
          aria-expanded={open}
          aria-label={open ? "收起配置出图设置" : "展开配置出图设置"}
          disabled={disabled || transitionPhase !== "idle"}
          onClick={open ? () => requestClose() : requestOpen}
          onPointerEnter={preloadGenerationBatchWorkspace}
          onFocus={preloadGenerationBatchWorkspace}
        >
          <SlidersHorizontal aria-hidden="true" />
          <span>配置出图设置</span>
          <ChevronDown className="command-generation-dock-chevron" aria-hidden="true" />
        </button>

        <div
          id="generation-settings-dock-content"
          className="command-generation-dock-content"
          aria-hidden={!open || transitionPhase !== "idle"}
          inert={!open || transitionPhase !== "idle"}
        >
          {visited && (
            <React.Suspense fallback={<div className="command-generation-dock-loading" role="status"><LoaderCircle className="animate-spin" />正在载入出图设置…</div>}>
              <LazyGenerationBatchWorkspace
                active={open}
                activeTask={activeTask}
                notify={notify}
                projectId={projectId}
                runtimeControls={runtimeControls}
                runTask={runTask}
              />
            </React.Suspense>
          )}
        </div>
      </section>
    </div>
  )
}
