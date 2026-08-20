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
  const connected = codexStatus?.connected === true

  const checkStatus = React.useCallback(async ({ quiet = false } = {}) => {
    setCodexChecking(true)
    try {
      const status = await codexStatusAdapter.getStatus()
      setCodexStatus(status)
      if (!quiet) notify(status.connected ? "Codex SDK 授权有效" : status.message, status.connected ? "good" : "warning")
    } catch (error) {
      setCodexStatus(null)
      if (!quiet) notify(safeMessage(error, "Codex SDK 状态检测失败"), "error")
    } finally {
      setCodexChecking(false)
    }
  }, [notify])

  const refreshRuntimeConfig = React.useCallback(async () => {
    try {
      setRuntimeConfig(await codexRuntimeConfigAdapter.get())
    } catch {
      setRuntimeConfig(null)
    }
  }, [])

  const authorize = React.useCallback(async () => {
    setCodexAuthorizing(true)
    setCodexChecking(true)
    try {
      const login = await codexStatusAdapter.startLogin()
      if (!login.alreadyConnected) notify("已打开内置 Codex CLI 登录，请在浏览器中完成授权", "warning")
      for (let attempt = 0; attempt < 120; attempt += 1) {
        if (attempt > 0) await new Promise((resolve) => window.setTimeout(resolve, 1500))
        const status = await codexStatusAdapter.getStatus()
        setCodexStatus(status)
        if (status.connected) {
          void refreshRuntimeConfig()
          notify(login.alreadyConnected ? "Codex SDK 授权有效" : "Codex 登录成功，后续启动将复用本机登录状态", "good")
          return
        }
      }
      notify("尚未完成 Codex 登录；完成浏览器授权后可点击重新检测", "warning")
    } catch (error) {
      notify(safeMessage(error, "内置 Codex CLI 登录启动失败"), "error")
    } finally {
      setCodexChecking(false)
      setCodexAuthorizing(false)
    }
  }, [notify, refreshRuntimeConfig])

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
    refreshRuntimeConfig,
    runtimeConfig,
    runtimeConfigLocked: activeProjectHasRunningTask,
    runtimeConfigSaving,
    updateRuntimeConfig,
  }
}
