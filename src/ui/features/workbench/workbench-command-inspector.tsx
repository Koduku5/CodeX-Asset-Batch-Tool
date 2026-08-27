import * as React from "react"
import { AlertTriangle, ChevronRight, ClipboardCopy, LoaderCircle, Network, RefreshCw, Sparkles, X } from "lucide-react"

import { Button } from "@/components/ui/button"
import type { JsonRecord } from "@/features/workbench/workbench-types"
import { SoftwareUpdateControl } from "@/features/workbench/software-update-control"
import { taskFailureSummary } from "@/features/workbench/workbench-utils"
import type { WorkbenchMotionLevel } from "@/features/workbench/workbench-shell"
import type { Notify } from "@/lib/app-types"
import { cn } from "@/lib/utils"
import { taskRequiresApplicationUpdate, taskRequiresSdkAuthorization } from "@/services/task-runtime-compatibility.mjs"

function TaskLogLines({ activeTask }: { activeTask: JsonRecord | null }) {
  if (!activeTask) return <p className="command-log-empty">暂无任务日志，开始任务后将在这里显示。</p>
  const lines = String(activeTask.log?.text || "任务已启动，等待日志…").split(/\r?\n/).filter(Boolean)
  return <>{lines.map((line, index) => {
    const match = line.match(/^\[([^\]]+)\]\s*(.*)$/)
    return <div className="command-log-entry" key={`${index}:${line}`}>
      <span className="command-log-time">{match?.[1] ?? String(index + 1).padStart(2, "0")}</span>
      <span className="command-log-message">{match?.[2] ?? line}</span>
    </div>
  })}</>
}

export function WorkbenchCommandInspector({
  activeTask,
  authorize,
  authorizing,
  check,
  checking,
  connected,
  copyLog,
  dismissFailure,
  failureDismissed,
  message,
  motionMode,
  notify,
  onOpenChange,
  open,
  retryAllowed,
  retryBusy,
  retryFailure,
  toggleMotion,
}: {
  activeTask: JsonRecord | null
  authorize: () => void
  authorizing: boolean
  check: () => void
  checking: boolean
  connected: boolean
  copyLog: () => void
  dismissFailure: () => void
  failureDismissed: boolean
  message: string | undefined
  motionMode: WorkbenchMotionLevel
  notify: Notify
  onOpenChange: (open: boolean) => void
  open: boolean
  retryAllowed: boolean
  retryBusy: boolean
  retryFailure: () => void
  toggleMotion: () => void
}) {
  const toggleRef = React.useRef<HTMLButtonElement>(null)
  const requiresApplicationUpdate = taskRequiresApplicationUpdate(activeTask)
  const requiresSdkAuthorization = taskRequiresSdkAuthorization(activeTask)

  React.useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return
      if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return
      onOpenChange(false)
      window.requestAnimationFrame(() => toggleRef.current?.focus())
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [onOpenChange, open])

  return <>
    <button ref={toggleRef} type="button" className={cn("command-inspector-toggle", !open && "is-closed")} onClick={() => onOpenChange(!open)} aria-expanded={open} aria-controls="workbench-command-inspector" aria-label={open ? "收起授权与任务日志" : "展开授权与任务日志"}>
      <ChevronRight aria-hidden="true" />
    </button>
    <aside id="workbench-command-inspector" aria-label="SDK 授权与任务日志" aria-hidden={!open} inert={!open} className={cn("command-inspector", !open && "is-closed")}>
      <section className="command-inspector-auth" aria-labelledby="command-sdk-title">
        <div className="command-section-head">
          <div><p className="command-kicker">Codex SDK</p><h3 id="command-sdk-title">授权检测</h3></div>
          <div className="flex items-center gap-1.5">
            <SoftwareUpdateControl notify={notify} />
            {checking ? <LoaderCircle className="size-4 animate-spin" aria-label="正在检测" /> : <span className={cn("command-dot", !connected && "is-danger")} aria-label={connected ? "SDK 已连接" : "SDK 未连接"} />}
          </div>
        </div>
        <p className="command-inspector-subtitle" aria-live="polite">{checking ? "正在检查 SDK 与登录状态…" : message ?? "Codex SDK 状态暂不可用"}</p>
        {!checking && !connected && <div className="command-auth-actions">
          <Button size="sm" onClick={authorize} disabled={authorizing}>{authorizing ? <LoaderCircle className="animate-spin" /> : <Network />}授权 Codex SDK</Button>
          <Button variant="ghost" size="icon-sm" onClick={check} aria-label="重新检测 Codex SDK"><RefreshCw /></Button>
        </div>}
        <Button type="button" variant="outline" size="sm" className="command-motion-control" onClick={toggleMotion} aria-label={`调整界面动效，当前${motionMode === "soft" ? "柔和" : motionMode === "vivid" ? "增强" : "标准"}`}>
          <Sparkles aria-hidden="true" />
          <span>动效强度</span>
          <strong>{motionMode === "soft" ? "柔和" : motionMode === "vivid" ? "增强" : "标准"}</strong>
        </Button>
      </section>

      <section className="command-inspector-log" aria-labelledby="command-log-title">
        <div className="command-section-head">
          <div><p className="command-kicker">Activity</p><h3 id="command-log-title">任务日志</h3></div>
          <button type="button" className="command-icon-button" onClick={copyLog} disabled={!activeTask?.log?.text} aria-label="复制任务日志"><ClipboardCopy aria-hidden="true" /></button>
        </div>

        {activeTask?.status === "failed" && !failureDismissed && <div role="alert" className="command-failure">
          <div><AlertTriangle aria-hidden="true" /><p><strong>流水线执行失败</strong><span>{taskFailureSummary(activeTask)}</span></p><button type="button" onClick={dismissFailure} aria-label="关闭错误提示"><X /></button></div>
          {!requiresApplicationUpdate && !requiresSdkAuthorization && <Button variant="outline" size="sm" onClick={retryFailure} disabled={!retryAllowed || retryBusy}>{retryBusy ? <LoaderCircle className="animate-spin" /> : <RefreshCw />}{retryBusy ? "正在恢复" : "从失败阶段恢复"}</Button>}
        </div>}

        <div className="command-log" role="log" aria-live="polite"><TaskLogLines activeTask={activeTask} /></div>
      </section>
    </aside>
  </>
}
