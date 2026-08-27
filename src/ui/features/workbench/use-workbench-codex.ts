import * as React from "react"

import {
  codexRuntimeConfigAdapter,
  codexStatusAdapter,
} from "@/features/workbench/workbench-adapters"
import {
  safeMessage,
} from "@/features/workbench/workbench-utils"
import {
  type JsonRecord,
  type ToastState,
} from "@/features/workbench/workbench-types"

type Notify = (message: string, tone?: ToastState["tone"]) => void

export function useWorkbenchCodex({
  activeProjectHasRunningTask,
  notify,
}: {
  activeProjectHasRunningTask: boolean
  notify: Notify
}) {
  const [codexStatus, setCodexStatus] = React.useState<JsonRecord | null>(null)
  const [codexChecking, setCodexChecking] = React.useState(true)
  const [codexAuthorizing, setCodexAuthorizing] = React.useState(false)
  const [runtimeConfig, setRuntimeConfig] = React.useState<JsonRecord | null>(null)
  const [runtimeConfigSaving, setRuntimeConfigSaving] = React.useState(false)
  const initialCheckRef = React.useRef(true)
  const checkSequenceRef = React.useRef(0)
  const connected = codexStatus?.state === "ready"

  const checkStatus = React.useCallback(async (options: {
    quiet?: boolean
    rediscover?: boolean
  } = {}) => {
    const quiet = options.quiet ?? false
    const rediscover = options.rediscover ?? !quiet
    const requestSequence = ++checkSequenceRef.current
    const showBusy = !quiet || initialCheckRef.current
    if (showBusy) setCodexChecking(true)
    try {
      if (rediscover && typeof window.kaDesktopBridge?.refreshCodexRuntime === "function") {
        const refresh = await window.kaDesktopBridge.refreshCodexRuntime()
        if (refresh?.ok !== true) throw new Error(refresh?.error?.message || "Codex Desktop 重新检测失败")
      }
      const status = await codexStatusAdapter.getStatus()
      if (requestSequence === checkSequenceRef.current) setCodexStatus(status)
      if (!quiet) notify(
        status.state === "ready" ? "Codex App Server 已连接" : status.message,
        status.state === "ready" ? "good" : status.state === "blocked" ? "error" : "warning",
      )
    } catch (error) {
      if (requestSequence === checkSequenceRef.current && showBusy) setCodexStatus(null)
      if (!quiet) notify(safeMessage(error, "Codex App Server 状态检测失败"), "error")
    } finally {
      initialCheckRef.current = false
      if (showBusy && requestSequence === checkSequenceRef.current) setCodexChecking(false)
    }
  }, [notify])

  React.useEffect(() => {
    if (codexAuthorizing) return undefined
    let cancelled = false
    let timer: number | undefined
    const schedule = () => {
      if (cancelled) return
      timer = window.setTimeout(run, document.visibilityState === "hidden" ? 15_000 : 5_000)
    }
    const run = async () => {
      await checkStatus({ quiet: true, rediscover: false })
      schedule()
    }
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") void checkStatus({ quiet: true, rediscover: false })
    }
    schedule()
    document.addEventListener("visibilitychange", onVisibilityChange)
    return () => {
      cancelled = true
      if (timer !== undefined) window.clearTimeout(timer)
      document.removeEventListener("visibilitychange", onVisibilityChange)
    }
  }, [checkStatus, codexAuthorizing])

  const refreshRuntimeConfig = React.useCallback(async () => {
    try {
      setRuntimeConfig(await codexRuntimeConfigAdapter.get())
    } catch {
      setRuntimeConfig(null)
    }
  }, [])

  const authorize = React.useCallback(async () => {
    checkSequenceRef.current += 1
    setCodexAuthorizing(true)
    setCodexChecking(true)
    try {
      const login = await codexStatusAdapter.startLogin()
      if (login.authUrl) {
        const nativeOpen = window.kaDesktopBridge?.openCodexLogin
        if (typeof nativeOpen === "function") {
          const opened = await nativeOpen({ authUrl: String(login.authUrl) })
          if (opened?.ok !== true) throw new Error(opened?.error?.message || "Codex 登录页面无法打开")
        } else {
          const opened = window.open(String(login.authUrl), "_blank", "noopener,noreferrer")
          if (!opened) throw new Error("Codex 登录页面被浏览器阻止")
        }
      }
      if (!login.alreadyConnected) notify("已打开 Codex 登录页面，请在浏览器中完成授权", "warning")
      for (let attempt = 0; attempt < 120; attempt += 1) {
        if (attempt > 0) await new Promise((resolve) => window.setTimeout(resolve, 1500))
        const status = await codexStatusAdapter.getStatus()
        setCodexStatus(status)
        if (status.state === "ready") {
          void refreshRuntimeConfig()
          notify(login.alreadyConnected ? "Codex 已连接" : "Codex 登录成功，后续启动将复用本机登录状态", "good")
          return
        }
        if (["blocked", "unavailable"].includes(String(status.state))) {
          notify(status.message, "error")
          return
        }
      }
      notify("尚未完成 Codex 登录；完成浏览器授权后可点击重新检测", "warning")
    } catch (error) {
      notify(safeMessage(error, "Codex 登录启动失败"), "error")
    } finally {
      setCodexChecking(false)
      setCodexAuthorizing(false)
    }
  }, [notify, refreshRuntimeConfig])

  const openCodexDesktop = React.useCallback(async () => {
    const open = window.kaDesktopBridge?.openCodexDesktop
    if (typeof open !== "function") {
      notify("当前环境不能直接打开 Codex Desktop", "warning")
      return
    }
    try {
      const result = await open()
      if (result?.ok !== true) throw new Error(result?.error?.message || "Codex Desktop 无法打开")
    } catch (error) {
      notify(safeMessage(error, "Codex Desktop 无法打开"), "error")
    }
  }, [notify])

  const updateRuntimeConfig = React.useCallback(async (next: {
    model: string
    reasoningEffort: string
    analysisConcurrency: number
  }) => {
    if (runtimeConfigSaving || activeProjectHasRunningTask) return
    setRuntimeConfigSaving(true)
    try {
      setRuntimeConfig(await codexRuntimeConfigAdapter.update(next))
      notify("Codex 模型与并发配置已保存；新任务将使用此配置")
    } catch (error) {
      notify(safeMessage(error, "Codex 模型配置保存失败"), "error")
    } finally {
      setRuntimeConfigSaving(false)
    }
  }, [activeProjectHasRunningTask, notify, runtimeConfigSaving])

  return {
    authorize,
    checkStatus,
    codexAuthorizing,
    codexChecking,
    codexStatus,
    connected,
    openCodexDesktop,
    refreshRuntimeConfig,
    runtimeConfig,
    runtimeConfigLocked: activeProjectHasRunningTask,
    runtimeConfigSaving,
    updateRuntimeConfig,
  }
}
