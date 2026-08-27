import * as React from "react"
import { AlertTriangle, CheckCircle2, X } from "lucide-react"

import { useTheme } from "@/components/theme-provider"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import type { ToastState } from "@/lib/app-types"
import { safeStorageGet, safeStorageSet } from "@/services/safe-web-storage.mjs"

export type WorkbenchMotionLevel = "soft" | "standard" | "vivid"

const nextMotionLevel = (level: WorkbenchMotionLevel): WorkbenchMotionLevel =>
  level === "soft" ? "standard" : level === "standard" ? "vivid" : "soft"

function isVisibleFocusTarget(target: HTMLElement | null): target is HTMLElement {
  if (!target?.isConnected || target.closest('[inert], [aria-hidden="true"]')) return false
  if (!target.matches('button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"]), [contenteditable="true"]')) return false
  const style = window.getComputedStyle(target)
  return style.display !== "none" && style.visibility !== "hidden"
}

function resolveDrawerReturnFocus(target: HTMLElement | null) {
  if (isVisibleFocusTarget(target)) return target
  const logo = document.querySelector<HTMLElement>(".command-logo")
  return isVisibleFocusTarget(logo) ? logo : null
}

export function useWorkbenchShell() {
  const { resolvedTheme, setTheme } = useTheme()
  const [motionMode, setMotionMode] = React.useState<WorkbenchMotionLevel>(() => {
    const stored = safeStorageGet("ka-prompt-studio.motion")
    if (stored === "soft" || stored === "standard" || stored === "vivid") return stored
    return stored === "reduced" ? "soft" : "standard"
  })
  const [systemReducedMotion, setSystemReducedMotion] = React.useState(() =>
    typeof window !== "undefined"
      && typeof window.matchMedia === "function"
      && window.matchMedia("(prefers-reduced-motion: reduce)").matches,
  )
  const [drawerOpen, setDrawerOpen] = React.useState(false)
  const [drawerMounted, setDrawerMounted] = React.useState(false)
  const [drawerTab, setDrawerTab] = React.useState("templates")
  const [toast, setToast] = React.useState<ToastState | null>(null)
  const toastSequence = React.useRef(0)
  const drawerPhase = React.useRef<"closed" | "opening" | "open" | "closing">("closed")
  const drawerReturnFocus = React.useRef<HTMLElement | null>(null)

  const notify = React.useCallback((message: string, tone: ToastState["tone"] = "good") => {
    const id = ++toastSequence.current
    setToast({ id, message, tone })
    if (tone !== "error") {
      window.setTimeout(
        () => setToast((current) => current?.id === id ? null : current),
        tone === "warning" ? 6500 : 3600,
      )
    }
  }, [])

  React.useEffect(() => {
    document.documentElement.dataset.motion = "full"
    document.documentElement.dataset.motionLevel = motionMode
    safeStorageSet("ka-prompt-studio.motion", motionMode)
  }, [motionMode])

  React.useEffect(() => {
    const media = window.matchMedia("(prefers-reduced-motion: reduce)")
    const sync = () => setSystemReducedMotion(media.matches)
    sync()
    media.addEventListener("change", sync)
    return () => media.removeEventListener("change", sync)
  }, [])

  const setStudioOpen = React.useCallback((
    open: boolean,
    tab?: string,
    returnFocusTarget?: HTMLElement | null,
  ) => {
    if (open && drawerPhase.current === "open") {
      if (tab) setDrawerTab(tab)
      return
    }
    if (!open && drawerPhase.current === "closed") return

    drawerPhase.current = open ? "open" : "closed"
    if (open) {
      if (tab) setDrawerTab(tab)
      drawerReturnFocus.current = returnFocusTarget?.isConnected
        ? returnFocusTarget
        : document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null
      setDrawerMounted(true)
      setDrawerOpen(true)
    } else {
      setDrawerOpen(false)
      const returnTarget = resolveDrawerReturnFocus(drawerReturnFocus.current)
      window.requestAnimationFrame(() => returnTarget?.focus())
      drawerReturnFocus.current = null
    }
  }, [])

  const closeStudio = React.useCallback(() => {
    setStudioOpen(false)
  }, [setStudioOpen])

  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return
      const eventTarget = event.target instanceof HTMLElement ? event.target : null
      const editingText = Boolean(eventTarget?.closest('input, textarea, select, [contenteditable="true"]'))
      const nestedDialog = document.querySelector('[role="dialog"]:not(#prompt-studio-drawer), [role="alertdialog"]')
      if (!editingText && (event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === "p") {
        event.preventDefault()
        setStudioOpen(true, "routes")
      }
      if (event.key === "Escape" && drawerOpen && !nestedDialog) {
        setStudioOpen(false)
      }
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [drawerOpen, setStudioOpen])

  return {
    closeStudio,
    drawerMounted,
    drawerOpen,
    drawerTab,
    motionMode,
    reducedMotion: systemReducedMotion,
    notify,
    resolvedTheme,
    setDrawerTab,
    setStudioOpen,
    setToast,
    toast,
    toggleMotion: () => setMotionMode(nextMotionLevel),
    toggleTheme: () => setTheme(resolvedTheme === "dark" ? "light" : "dark"),
  }
}


export function WorkbenchToast({ toast, close }: { toast: ToastState | null; close: () => void }) {
  if (!toast) return null
  return (
    <div role={toast.tone === "error" ? "alert" : "status"} aria-live={toast.tone === "error" ? "assertive" : "polite"} className={cn(
      "fixed top-14 right-4 z-[80] flex w-[min(calc(100vw-2rem),520px)] items-start gap-3 rounded-xl border bg-popover px-4 py-3 text-sm text-popover-foreground shadow-overlay animate-popover-in",
      toast.tone === "error" && "border-destructive/45",
      toast.tone === "warning" && "border-warning/45",
      toast.tone === "good" && "border-success/35",
    )}>
      {toast.tone === "good" ? <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" /> : <AlertTriangle className={cn("mt-0.5 size-4 shrink-0", toast.tone === "error" ? "text-destructive" : "text-warning")} />}
      <div className="min-w-0 flex-1">
        <p className="font-semibold">{toast.tone === "error" ? "操作失败" : toast.tone === "warning" ? "请注意" : "操作完成"}</p>
        <p className="mt-0.5 break-words text-xs leading-relaxed text-muted-foreground">{toast.message}</p>
      </div>
      <Button variant="ghost" size="icon-sm" className="-mr-2 -mt-1" onClick={close} aria-label="关闭提示"><X /></Button>
    </div>
  )
}
