import * as React from "react"

import {
  codexAgentChatAdapter,
  codexStatusAdapter,
} from "@/features/workbench/workbench-adapters"
import {
  safeMessage,
} from "@/features/workbench/workbench-utils"
import {
  type JsonRecord,
  type ToastState,
} from "@/features/workbench/workbench-types"
import {
  followAgentSession,
  forgetAgentSession,
  shouldReplaceAgentSession,
} from "@/services/agent-chat-session-state.mjs"
import { createLatestRequestGate } from "@/services/latest-request-gate.mjs"

type Notify = (message: string, tone?: ToastState["tone"]) => void

type WorkbenchCodexOptions = {
  activeProjectHasRunningTask: boolean
  activeProjectId: string | null
  notify: Notify
}

export function useWorkbenchCodex({
  activeProjectHasRunningTask,
  activeProjectId,
  notify,
}: WorkbenchCodexOptions) {
  const [codexStatus, setCodexStatus] = React.useState<JsonRecord | null>(null)
  const [codexChecking, setCodexChecking] = React.useState(true)
  const [codexAuthorizing, setCodexAuthorizing] = React.useState(false)
  const [runtimeConfig, setRuntimeConfig] = React.useState<JsonRecord | null>(null)
  const [runtimeConfigSaving, setRuntimeConfigSaving] = React.useState(false)
  const [sessions, setSessions] = React.useState<Record<string, JsonRecord>>({})
  const [drafts, setDrafts] = React.useState<Record<string, string>>({})
  const [sendingProjects, setSendingProjects] = React.useState<string[]>([])
  const watchedSessionIds = React.useRef(new Set<string>())
  const activeSessionIds = React.useRef<Record<string, string>>({})
  const sendInFlightProjects = React.useRef(new Set<string>())
  const forgetInFlightProjects = React.useRef(new Set<string>())
  const sessionsRef = React.useRef(sessions)
  const restoreGate = React.useRef(createLatestRequestGate())
  sessionsRef.current = sessions

  const connected = codexStatus?.connected === true
  const activeSession = activeProjectId ? sessions[activeProjectId] ?? null : null
  const confirmedProposalIds = Array.isArray(activeSession?.messages)
    ? activeSession.messages
      .filter((message: JsonRecord) => message?.proposalConfirmed === true)
      .map((message: JsonRecord) => String(message.messageId))
    : []
  const activeDraft = activeProjectId ? drafts[activeProjectId] ?? "" : ""
  const sendingMessage = activeProjectId ? sendingProjects.includes(activeProjectId) : false
  const runtimeConfigLocked = activeProjectHasRunningTask || sendingMessage || activeSession?.status === "running"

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
      setRuntimeConfig(await codexAgentChatAdapter.getRuntimeConfig())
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

  const acceptSession = React.useCallback((projectId: string, session: JsonRecord) => {
    const sessionId = String(session.sessionId ?? "")
    if (!sessionId || activeSessionIds.current[projectId] !== sessionId) return false
    if (!shouldReplaceAgentSession(sessionsRef.current[projectId], session)) return false
    sessionsRef.current = { ...sessionsRef.current, [projectId]: session }
    setSessions((items) => ({ ...items, [projectId]: session }))
    return true
  }, [])

  const watchSession = React.useCallback(async (projectId: string, session: JsonRecord) => {
    const sessionId = String(session.sessionId ?? "")
    if (!sessionId || watchedSessionIds.current.has(sessionId)) return
    watchedSessionIds.current.add(sessionId)
    try {
      const current = await followAgentSession({
        projectId,
        initialSession: session,
        getSession: (input: { projectId: string; sessionId: string }) => codexAgentChatAdapter.getSession(input),
        onSession: (next: JsonRecord) => { acceptSession(projectId, next) },
        isActive: () => activeSessionIds.current[projectId] === sessionId,
        wait: (milliseconds: number) => new Promise((resolve) => window.setTimeout(resolve, milliseconds)),
      })
      if (current.status === "failed") notify(current.error || "Agent 对话失败", "error")
    } catch (error) {
      if ((error as any)?.code === "CHAT_SESSION_NOT_FOUND" && activeSessionIds.current[projectId] === sessionId) {
        const recovered = await codexAgentChatAdapter.getLatestSession({ projectId }).catch(() => null)
        if (recovered?.sessionId === sessionId && activeSessionIds.current[projectId] === sessionId) {
          acceptSession(projectId, recovered)
          notify("Agent 服务已重启；未完成的一轮已标记为中断，可以基于已保存历史继续", "warning")
          return
        }
        delete activeSessionIds.current[projectId]
        forgetAgentSession(projectId)
        const nextSessionState = { ...sessionsRef.current }
        delete nextSessionState[projectId]
        sessionsRef.current = nextSessionState
        setSessions((items) => {
          const next = { ...items }
          delete next[projectId]
          return next
        })
        notify("Agent 对话历史已不存在，请新建对话继续", "warning")
      } else {
        notify(safeMessage(error, "Agent 对话状态跟踪中断"), "error")
      }
    } finally {
      watchedSessionIds.current.delete(sessionId)
    }
  }, [acceptSession, notify])

  React.useEffect(() => {
    const token = restoreGate.current.begin()
    if (!activeProjectId) return () => restoreGate.current.invalidate(token)
    const current = sessionsRef.current[activeProjectId]
    if (current?.sessionId) {
      activeSessionIds.current[activeProjectId] = String(current.sessionId)
      if (current.status === "running") void watchSession(activeProjectId, current)
      return () => restoreGate.current.invalidate(token)
    }
    void codexAgentChatAdapter.getLatestSession({ projectId: activeProjectId }).then((session) => {
      if (!restoreGate.current.isCurrent(token)) return
      if (!session) {
        delete activeSessionIds.current[activeProjectId]
        forgetAgentSession(activeProjectId)
        return
      }
      const sessionId = String(session.sessionId)
      activeSessionIds.current[activeProjectId] = sessionId
      acceptSession(activeProjectId, session)
      if (session.status === "running") void watchSession(activeProjectId, session)
    }).catch((error: unknown) => {
      if (!restoreGate.current.isCurrent(token)) return
      delete activeSessionIds.current[activeProjectId]
      forgetAgentSession(activeProjectId)
      notify(safeMessage(error, "Agent 对话恢复失败"), "warning")
    })
    return () => restoreGate.current.invalidate(token)
  }, [acceptSession, activeProjectId, notify, watchSession])

  const sendMessage = React.useCallback(async () => {
    if (!activeProjectId || !connected || sendInFlightProjects.current.has(activeProjectId)) return
    const projectId = activeProjectId
    const currentSession = sessionsRef.current[projectId] ?? null
    if (currentSession?.status === "running") return
    const message = activeDraft.trim()
    if (!message) return
    const originalDraft = activeDraft
    sendInFlightProjects.current.add(projectId)
    setSendingProjects((items) => items.includes(projectId) ? items : [...items, projectId])
    try {
      const session = await codexAgentChatAdapter.sendMessage({
        projectId,
        sessionId: currentSession?.sessionId ?? null,
        message,
      })
      activeSessionIds.current[projectId] = String(session.sessionId)
      acceptSession(projectId, session)
      setDrafts((items) => items[projectId] === originalDraft ? { ...items, [projectId]: "" } : items)
      setRuntimeConfig(session.runtimeConfig)
      void watchSession(projectId, session)
    } catch (error) {
      notify(safeMessage(error, "Agent 消息发送失败"), "error")
    } finally {
      sendInFlightProjects.current.delete(projectId)
      setSendingProjects((items) => items.filter((item) => item !== projectId))
    }
  }, [acceptSession, activeDraft, activeProjectId, connected, notify, watchSession])

  const cancelSession = React.useCallback(async () => {
    if (!activeProjectId || !activeSession?.sessionId || activeSession.status !== "running") return
    try {
      const session = await codexAgentChatAdapter.cancelSession({
        projectId: activeProjectId,
        sessionId: activeSession.sessionId,
      })
      acceptSession(activeProjectId, session)
    } catch (error) {
      notify(safeMessage(error, "Agent 对话停止失败"), "error")
    }
  }, [acceptSession, activeProjectId, activeSession, notify])

  const newConversation = React.useCallback(async () => {
    if (!activeProjectId || activeSession?.status === "running" || sendInFlightProjects.current.has(activeProjectId)) return
    const projectId = activeProjectId
    if (forgetInFlightProjects.current.has(projectId)) return
    forgetInFlightProjects.current.add(projectId)
    try {
      await codexAgentChatAdapter.forgetLatestSession({ projectId })
      delete activeSessionIds.current[projectId]
      forgetAgentSession(projectId)
      const nextSessionState = { ...sessionsRef.current }
      delete nextSessionState[projectId]
      sessionsRef.current = nextSessionState
      setSessions((items) => {
        const next = { ...items }
        delete next[projectId]
        return next
      })
      setDrafts((items) => ({ ...items, [projectId]: "" }))
    } catch (error) {
      notify(safeMessage(error, "新建对话前无法清理旧历史"), "error")
    } finally {
      forgetInFlightProjects.current.delete(projectId)
    }
  }, [activeProjectId, activeSession?.status, notify])

  const updateRuntimeConfig = React.useCallback(async (next: {
    model: string; reasoningEffort: string; analysisConcurrency: number
  }) => {
    if (runtimeConfigSaving || activeProjectHasRunningTask || activeSession?.status === "running"
      || (activeProjectId && sendInFlightProjects.current.has(activeProjectId))) return
    setRuntimeConfigSaving(true)
    try {
      const updated = await codexAgentChatAdapter.updateRuntimeConfig(next)
      setRuntimeConfig(updated)
      if (activeProjectId) {
        try {
          await codexAgentChatAdapter.forgetLatestSession({ projectId: activeProjectId })
        } catch (error) {
          notify(safeMessage(error, "模型配置已保存，但旧对话历史清理失败"), "warning")
          return
        }
        delete activeSessionIds.current[activeProjectId]
        forgetAgentSession(activeProjectId)
        const nextSessionState = { ...sessionsRef.current }
        delete nextSessionState[activeProjectId]
        sessionsRef.current = nextSessionState
        setSessions((items) => {
          const nextSessions = { ...items }
          delete nextSessions[activeProjectId]
          return nextSessions
        })
      }
      notify("Codex 模型与并发配置已保存；新对话和新任务将使用此配置")
    } catch (error) {
      notify(safeMessage(error, "Codex 模型配置保存失败"), "error")
    } finally {
      setRuntimeConfigSaving(false)
    }
  }, [activeProjectHasRunningTask, activeProjectId, activeSession?.status, notify, runtimeConfigSaving])

  const setActiveDraft = React.useCallback((value: string) => {
    if (activeProjectId) setDrafts((items) => ({ ...items, [activeProjectId]: value }))
  }, [activeProjectId])

  const markProposalConfirmed = React.useCallback(async (messageId: string) => {
    const projectId = activeProjectId
    const sessionId = String(activeSession?.sessionId ?? "")
    if (!projectId || !sessionId || !messageId) return false
    try {
      const session = await codexAgentChatAdapter.confirmProposal({ projectId, sessionId, messageId })
      activeSessionIds.current[projectId] = sessionId
      acceptSession(projectId, session)
      return true
    } catch (error) {
      notify(safeMessage(error, "Agent 操作建议确认状态保存失败，本次未执行建议"), "error")
      return false
    }
  }, [acceptSession, activeProjectId, activeSession?.sessionId, notify])

  return {
    activeDraft,
    activeSession,
    authorize,
    cancelSession,
    checkStatus,
    codexAuthorizing,
    codexChecking,
    codexStatus,
    confirmedProposalIds,
    connected,
    markProposalConfirmed,
    newConversation,
    refreshRuntimeConfig,
    runtimeConfig,
    runtimeConfigLocked,
    runtimeConfigSaving,
    sendMessage,
    sendingMessage,
    setActiveDraft,
    updateRuntimeConfig,
  }
}
