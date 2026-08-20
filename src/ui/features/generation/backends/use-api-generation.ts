import * as React from "react"

import { SHEETS } from "@/lib/asset-catalog"
import type { JsonRecord, Notify } from "@/lib/app-types"
import { safeMessage } from "@/lib/error-message"
import { createLatestRequestGate } from "@/services/latest-request-gate.mjs"
import { generationCatalogAdapter } from "@/features/generation/generation-adapters"
import { useApiBatchStatus } from "@/features/generation/backends/use-api-batch-status"

type Options = {
  backend: string
  notify: Notify
  onBackendChange: (backend: string) => void
  projectId: string | null
}

export function useApiGeneration({ backend, notify, onBackendChange, projectId }: Options) {
  const [passwordVisible, setPasswordVisible] = React.useState(false)
  const [draft, setDraft] = React.useState({
    baseUrl: "https://canvas.dopamine.video", username: "", password: "", maxWorkers: "2", aspectRatio: "1:1", imageSize: "1K",
  })
  const [catalog, setCatalog] = React.useState<{ baseUrl: string; projects: JsonRecord[]; models: JsonRecord[] } | null>(null)
  const [remoteProjectId, setRemoteProjectId] = React.useState("")
  const [modelId, setModelId] = React.useState("")
  const [operation, setOperation] = React.useState<"generate" | "directory_redraw">("generate")
  const [sourceFolder, setSourceFolder] = React.useState<{ selectionToken: string; name: string } | null>(null)
  const [outputFolder, setOutputFolder] = React.useState<{ selectionToken: string; name: string } | null>(null)
  const [redrawPrompt, setRedrawPrompt] = React.useState("")
  const [promptTemplates, setPromptTemplates] = React.useState<Record<string, string> | null>(null)
  const [activePromptSheet, setActivePromptSheet] = React.useState<string>("角色")
  const [busy, setBusy] = React.useState(false)
  const catalogGate = React.useRef(createLatestRequestGate())
  const templateGate = React.useRef(createLatestRequestGate())
  const startGate = React.useRef(createLatestRequestGate())
  const connectInFlight = React.useRef(false)
  const startInFlight = React.useRef(false)
  const batchStatus = useApiBatchStatus({ notify, projectId })

  React.useEffect(() => {
    catalogGate.current.invalidate()
    connectInFlight.current = false
    setCatalog(null)
    setRemoteProjectId("")
    setModelId("")
    setBusy(false)
  }, [draft.baseUrl, draft.password, draft.username, projectId])

  React.useEffect(() => {
    startGate.current.invalidate()
    startInFlight.current = false
    return () => startGate.current.invalidate()
  }, [projectId])

  React.useEffect(() => {
    if (backend !== "api" || promptTemplates) {
      templateGate.current.invalidate()
      return
    }
    const token = templateGate.current.begin()
    void generationCatalogAdapter.getApiDefaultTemplates().then((templates: JsonRecord) => {
      if (templateGate.current.isCurrent(token)) {
        setPromptTemplates(Object.fromEntries(SHEETS.map((sheet) => [sheet, String(templates[sheet] ?? "")])))
      }
    }).catch((error: unknown) => {
      if (templateGate.current.isCurrent(token)) notify(safeMessage(error, "API 提示词模板读取失败"), "error")
    })
    return () => templateGate.current.invalidate(token)
  }, [backend, notify, promptTemplates])

  const connectCatalog = React.useCallback(async () => {
    if (!projectId || connectInFlight.current) return
    const loadCatalog = window.kaDesktopBridge?.loadApiCatalog
    if (typeof loadCatalog !== "function") {
      notify("当前桌面版本没有接入无限画板登录能力", "warning")
      return
    }
    const baseUrl = draft.baseUrl.trim()
    const username = draft.username.trim()
    if (!baseUrl || !username || !draft.password) {
      notify("请先填写服务地址、登录账号和密码", "warning")
      return
    }
    const token = catalogGate.current.begin()
    connectInFlight.current = true
    setBusy(true)
    try {
      const response = await loadCatalog({ projectId, baseUrl, username, password: draft.password })
      if (!catalogGate.current.isCurrent(token)) return
      const projects = Array.isArray(response?.data?.projects) ? response.data.projects : []
      const models = Array.isArray(response?.data?.models) ? response.data.models : []
      if (response?.ok !== true || response?.data?.projectId !== projectId || !projects.length || !models.length) {
        throw new Error(response?.error?.message || "没有读取到可用项目或生图模型")
      }
      setCatalog({ baseUrl: response.data.baseUrl, projects, models })
      setRemoteProjectId(String(projects[0].id))
      setModelId(String(models[0].id))
      notify(`连接成功：读取到 ${projects.length} 个项目、${models.length} 个生图模型`)
    } catch (error) {
      if (catalogGate.current.isCurrent(token)) notify(safeMessage(error, "无限画板登录失败"), "error")
    } finally {
      if (catalogGate.current.isCurrent(token)) {
        connectInFlight.current = false
        setBusy(false)
      }
    }
  }, [draft.baseUrl, draft.password, draft.username, notify, projectId])

  const chooseDirectory = React.useCallback(async (purpose: "source" | "output") => {
    const choose = window.kaDesktopBridge?.selectApiDirectory
    if (typeof choose !== "function") {
      notify("当前桌面版本没有文件夹选择能力", "warning")
      return
    }
    try {
      const response = await choose({ purpose })
      if (response?.ok !== true) throw new Error(response?.error?.message || "文件夹选择失败")
      if (response.data?.canceled) return
      const selected = { selectionToken: String(response.data?.selectionToken || ""), name: String(response.data?.name || "已选择文件夹") }
      if (!selected.selectionToken) throw new Error("文件夹选择结果无效")
      if (purpose === "source") setSourceFolder(selected)
      else setOutputFolder(selected)
    } catch (error) {
      notify(safeMessage(error, "文件夹选择失败"), "error")
    }
  }, [notify])

  const startBatch = React.useCallback(async () => {
    if (startInFlight.current || batchStatus.running) return
    if (!projectId || !catalog) {
      notify("请先连接账号并读取项目与模型", "warning")
      return
    }
    const start = window.kaDesktopBridge?.startApiBatch
    if (typeof start !== "function") {
      notify("当前桌面版本没有无限画板后台执行能力", "warning")
      return
    }
    const maxWorkers = Number.parseInt(draft.maxWorkers, 10)
    if (!remoteProjectId || !modelId) return notify("请选择目标项目和生图模型", "warning")
    if (!Number.isInteger(maxWorkers) || maxWorkers < 1 || maxWorkers > 16) return notify("并发数量必须是 1–16", "warning")
    if (operation === "directory_redraw" && (!sourceFolder || !outputFolder || !redrawPrompt.trim())) {
      return notify("批量修改需要选择原图、输出文件夹并填写统一修改要求", "warning")
    }
    if (operation === "generate" && (!promptTemplates || SHEETS.some((sheet) => !promptTemplates[sheet]?.trim()))) {
      return notify("五类 API 提示词模板必须全部填写", "warning")
    }
    const token = startGate.current.begin()
    startInFlight.current = true
    setBusy(true)
    try {
      const response = await start({
        projectId, baseUrl: catalog.baseUrl, username: draft.username.trim(), password: draft.password,
        remoteProjectId, modelId, maxWorkers, aspectRatio: draft.aspectRatio, imageSize: draft.imageSize, operation,
        ...(operation === "generate" ? { promptTemplates: promptTemplates! } : {}),
        ...(operation === "directory_redraw" ? {
          sourceSelectionToken: sourceFolder!.selectionToken,
          outputSelectionToken: outputFolder!.selectionToken,
          redrawPrompt: redrawPrompt.trim(),
        } : {}),
      })
      if (!startGate.current.isCurrent(token)) return
      const receipt = response?.data
      if (response?.ok !== true || receipt?.projectId !== projectId || receipt?.started !== true
        || !/^api-batch-[A-Za-z0-9-]{1,100}$/u.test(String(receipt?.jobId || ""))
        || !["starting", "running"].includes(receipt?.status) || !Number.isFinite(Date.parse(receipt?.startedAt))) {
        throw new Error(response?.error?.message || "任务没有成功启动")
      }
      onBackendChange("api")
      batchStatus.trackStarted(receipt, operation)
      notify(operation === "directory_redraw" ? "文件夹批量修改已受理，正在跟踪执行结果" : "Infinite Canvas API 批量出图已受理，正在跟踪执行结果")
    } catch (error) {
      if (startGate.current.isCurrent(token)) notify(safeMessage(error, "无限画板任务启动失败"), "error")
    } finally {
      if (startGate.current.isCurrent(token)) {
        startInFlight.current = false
        setBusy(false)
      }
    }
  }, [batchStatus, catalog, draft, modelId, notify, onBackendChange, operation, outputFolder, projectId, promptTemplates, redrawPrompt, remoteProjectId, sourceFolder])

  return {
    activePromptSheet, batchStatus: batchStatus.status, busy, catalog, chooseDirectory, connectCatalog, draft,
    modelId, operation, outputFolder, passwordVisible, promptTemplates, redrawPrompt, remoteProjectId,
    running: batchStatus.running, setActivePromptSheet, setDraft, setModelId, setOperation, setPasswordVisible,
    setPromptTemplates, setRedrawPrompt, setRemoteProjectId, sourceFolder, startBatch,
  }
}

export type ApiGenerationController = ReturnType<typeof useApiGeneration>
