import * as React from "react"

import {
  type JsonRecord,
  type ToastState,
} from "@/features/workbench/workbench-types"
import {
  catalogAdapter,
} from "@/features/workbench/workbench-adapters"
import {
  safeMessage,
} from "@/features/workbench/workbench-utils"
import {
  SHEETS,
} from "@/features/workbench/workbench-constants"
import { createLatestRequestGate } from "@/services/latest-request-gate.mjs"
import {
  classifyApiBatchStatus,
  interruptedApiBatchStatus,
} from "@/services/api-batch-watch-state.mjs"

type UseBatchApiStudioOptions = {
  backend: string
  notify: (message: string, tone?: ToastState["tone"]) => void
  onBackendChange: (backend: string) => void
  projectId: string | null
  setLoading: React.Dispatch<React.SetStateAction<boolean>>
}

const MAX_API_STATUS_FAILURES = 8

export function useBatchApiStudio({ backend, notify, onBackendChange, projectId, setLoading }: UseBatchApiStudioOptions) {
  const [apiPasswordVisible, setApiPasswordVisible] = React.useState(false)
  const [apiDraft, setApiDraft] = React.useState({
    baseUrl: "https://canvas.dopamine.video",
    username: "",
    password: "",
    maxWorkers: "2",
    aspectRatio: "1:1",
    imageSize: "1K",
  })
  const [apiCatalog, setApiCatalog] = React.useState<{ baseUrl: string; projects: JsonRecord[]; models: JsonRecord[] } | null>(null)
  const [apiRemoteProjectId, setApiRemoteProjectId] = React.useState("")
  const [apiModelId, setApiModelId] = React.useState("")
  const [apiOperation, setApiOperation] = React.useState<"generate" | "directory_redraw">("generate")
  const [apiSourceFolder, setApiSourceFolder] = React.useState<{ selectionToken: string; name: string } | null>(null)
  const [apiOutputFolder, setApiOutputFolder] = React.useState<{ selectionToken: string; name: string } | null>(null)
  const [apiRedrawPrompt, setApiRedrawPrompt] = React.useState("")
  const [apiPromptTemplates, setApiPromptTemplates] = React.useState<Record<string, string> | null>(null)
  const [activeApiPromptSheet, setActiveApiPromptSheet] = React.useState<string>("角色")
  const catalogLoadGate = React.useRef(createLatestRequestGate())
  const templateLoadGate = React.useRef(createLatestRequestGate())
  const batchStatusGate = React.useRef(createLatestRequestGate())
  const batchStartGate = React.useRef(createLatestRequestGate())
  const connectAttempt = React.useRef<number | null>(null)
  const batchStartInFlight = React.useRef<number | null>(null)
  const [apiBatchStatus, setApiBatchStatus] = React.useState<JsonRecord | null>(null)

  React.useEffect(() => {
    catalogLoadGate.current.invalidate()
    connectAttempt.current = null
    setApiCatalog(null)
    setApiRemoteProjectId("")
    setApiModelId("")
    setLoading(false)
  }, [apiDraft.baseUrl, apiDraft.password, apiDraft.username, projectId, setLoading])

  React.useEffect(() => {
    batchStatusGate.current.invalidate()
    batchStartGate.current.invalidate()
    batchStartInFlight.current = null
    setApiBatchStatus(null)
    return () => {
      batchStatusGate.current.invalidate()
      batchStartGate.current.invalidate()
    }
  }, [projectId])

  React.useEffect(() => {
    if (backend !== "api" || apiPromptTemplates) {
      templateLoadGate.current.invalidate()
      return
    }
    const token = templateLoadGate.current.begin()
    void catalogAdapter.getApiDefaultTemplates()
      .then((templates: JsonRecord) => {
        if (templateLoadGate.current.isCurrent(token)) {
          setApiPromptTemplates(Object.fromEntries(SHEETS.map((sheet) => [sheet, String(templates[sheet] ?? "")])))
        }
      })
      .catch((error: unknown) => {
        if (templateLoadGate.current.isCurrent(token)) notify(safeMessage(error, "API 提示词模板读取失败"), "error")
      })
    return () => templateLoadGate.current.invalidate(token)
  }, [apiPromptTemplates, backend, notify])

  const watchApiBatch = React.useCallback(async (
    requestedProjectId: string,
    jobId: string,
    operation: string,
    { token: existingToken = null, notifyTerminal = true }: { token?: number | null; notifyTerminal?: boolean } = {},
  ) => {
    const getStatus = window.kaDesktopBridge?.getApiBatchStatus
    if (typeof getStatus !== "function") {
      notify("任务已受理，但当前桌面版本无法跟踪最终状态；请查看项目日志确认结果", "warning")
      return
    }
    const token = existingToken ?? batchStatusGate.current.begin()
    let watchedJobId = jobId
    let shouldNotifyTerminal = notifyTerminal
    let failures = 0
    let outageReported = false
    while (batchStatusGate.current.isCurrent(token)) {
      await new Promise((resolve) => window.setTimeout(resolve, failures ? Math.min(5000, 1000 * (2 ** failures)) : 1200))
      if (!batchStatusGate.current.isCurrent(token)) return
      try {
        const response = await getStatus({ projectId: requestedProjectId })
        if (!batchStatusGate.current.isCurrent(token)) return
        if (response?.ok !== true) throw new Error(response?.error?.message || "任务状态读取失败")
        const classified = classifyApiBatchStatus(response.data, {
          projectId: requestedProjectId,
          watchedJobId,
        })
        const status = classified.status
        setApiBatchStatus(status)
        if (classified.phase === "idle") {
          notify("后台任务记录已重置，本次自动跟踪已结束；如需继续可重新启动任务", "warning")
          return
        }
        if (classified.relationship === "superseded") {
          if (classified.phase === "active") {
            watchedJobId = String(status.jobId)
            shouldNotifyTerminal = false
            failures = 0
            outageReported = false
            continue
          }
          return
        }
        failures = 0
        outageReported = false
        if (status.status === "succeeded") {
          if (shouldNotifyTerminal) notify(operation === "directory_redraw" ? "文件夹批量修改已完成" : "Infinite Canvas API 批量出图已完成")
          return
        }
        if (status.status === "failed") {
          const detail = String(status.log?.text || "").trim().split(/\r?\n/u).filter(Boolean).at(-1)
          if (shouldNotifyTerminal) notify(`无限画板任务执行失败${detail ? `：${detail.slice(0, 240)}` : ""}`, "error")
          return
        }
      } catch (error) {
        failures += 1
        if (failures > 5 && !outageReported) {
          outageReported = true
          notify(safeMessage(error, "无限画板任务状态暂时无法读取，正在继续重连"), "error")
        }
        if (failures >= MAX_API_STATUS_FAILURES) {
          setApiBatchStatus((current) => interruptedApiBatchStatus(
            current,
            "连续多次无法读取任务状态，自动跟踪已停止",
          ))
          notify("连续多次无法读取无限画板任务状态；自动跟踪已停止，可重新进入当前项目后刷新", "error")
          return
        }
      }
    }
  }, [notify])

  React.useEffect(() => {
    if (!projectId) return
    const getStatus = window.kaDesktopBridge?.getApiBatchStatus
    if (typeof getStatus !== "function") return
    const requestedProjectId = projectId
    const token = batchStatusGate.current.begin()
    void getStatus({ projectId: requestedProjectId }).then((response) => {
      if (!batchStatusGate.current.isCurrent(token)) return
      if (response?.ok !== true) throw new Error(response?.error?.message || "任务状态读取失败")
      const classified = classifyApiBatchStatus(response.data, { projectId: requestedProjectId })
      const status = classified.status
      setApiBatchStatus(status)
      if (classified.phase === "active") {
        void watchApiBatch(requestedProjectId, String(status.jobId), "generate", {
          token,
          notifyTerminal: false,
        })
      }
    }).catch((error: unknown) => {
      if (batchStatusGate.current.isCurrent(token)) notify(safeMessage(error, "无限画板任务状态恢复失败"), "warning")
    })
    return () => batchStatusGate.current.invalidate(token)
  }, [notify, projectId, watchApiBatch])

  const connectApiCatalog = async () => {
    if (!projectId) return
    if (connectAttempt.current !== null) return
    const loadCatalog = window.kaDesktopBridge?.loadApiCatalog
    if (typeof loadCatalog !== "function") {
      notify("当前桌面版本没有接入无限画板登录能力", "warning")
      return
    }
    const baseUrl = apiDraft.baseUrl.trim()
    const username = apiDraft.username.trim()
    if (!baseUrl || !username || !apiDraft.password) {
      notify("请先填写服务地址、登录账号和密码", "warning")
      return
    }
    const requestedProjectId = projectId
    const token = catalogLoadGate.current.begin()
    connectAttempt.current = token
    setLoading(true)
    try {
      const response = await loadCatalog({ projectId: requestedProjectId, baseUrl, username, password: apiDraft.password })
      if (!catalogLoadGate.current.isCurrent(token)) return
      const projects = Array.isArray(response?.data?.projects) ? response.data.projects : []
      const models = Array.isArray(response?.data?.models) ? response.data.models : []
      if (response?.ok !== true || response?.data?.projectId !== requestedProjectId || !projects.length || !models.length) {
        throw new Error(response?.error?.message || "没有读取到可用项目或生图模型")
      }
      setApiCatalog({ baseUrl: response.data.baseUrl, projects, models })
      setApiRemoteProjectId(String(projects[0].id))
      setApiModelId(String(models[0].id))
      notify(`连接成功：读取到 ${projects.length} 个项目、${models.length} 个生图模型`)
    } catch (error) {
      if (catalogLoadGate.current.isCurrent(token)) notify(safeMessage(error, "无限画板登录失败"), "error")
    } finally {
      if (catalogLoadGate.current.isCurrent(token)) {
        connectAttempt.current = null
        setLoading(false)
      }
    }
  }

  const chooseApiDirectory = async (purpose: "source" | "output") => {
    const chooseDirectory = window.kaDesktopBridge?.selectApiDirectory
    if (typeof chooseDirectory !== "function") {
      notify("当前桌面版本没有文件夹选择能力", "warning")
      return
    }
    try {
      const response = await chooseDirectory({ purpose })
      if (response?.ok !== true) throw new Error(response?.error?.message || "文件夹选择失败")
      if (response.data?.canceled) return
      const selected = { selectionToken: String(response.data?.selectionToken || ""), name: String(response.data?.name || "已选择文件夹") }
      if (!selected.selectionToken) throw new Error("文件夹选择结果无效")
      if (purpose === "source") setApiSourceFolder(selected)
      else setApiOutputFolder(selected)
    } catch (error) {
      notify(safeMessage(error, "文件夹选择失败"), "error")
    }
  }

  const startApiBatch = async () => {
    if (batchStartInFlight.current !== null || ["starting", "running", "stopping"].includes(String(apiBatchStatus?.status || ""))) return
    if (!projectId || !apiCatalog) {
      notify("请先连接账号并读取项目与模型", "warning")
      return
    }
    const startBatch = window.kaDesktopBridge?.startApiBatch
    if (typeof startBatch !== "function") {
      notify("当前桌面版本没有无限画板后台执行能力", "warning")
      return
    }
    const maxWorkers = Number.parseInt(apiDraft.maxWorkers, 10)
    if (!apiRemoteProjectId || !apiModelId) {
      notify("请选择目标项目和生图模型", "warning")
      return
    }
    if (!Number.isInteger(maxWorkers) || maxWorkers < 1 || maxWorkers > 16) {
      notify("并发数量必须是 1–16", "warning")
      return
    }
    if (apiOperation === "directory_redraw" && (!apiSourceFolder || !apiOutputFolder || !apiRedrawPrompt.trim())) {
      notify("批量修改需要选择原图、输出文件夹并填写统一修改要求", "warning")
      return
    }
    if (apiOperation === "generate" && (!apiPromptTemplates || SHEETS.some((sheet) => !apiPromptTemplates[sheet]?.trim()))) {
      notify("五类 API 提示词模板必须全部填写", "warning")
      return
    }
    const requestedProjectId = projectId
    const startToken = batchStartGate.current.begin()
    batchStartInFlight.current = startToken
    setLoading(true)
    try {
      const response = await startBatch({
        projectId: requestedProjectId,
        baseUrl: apiCatalog.baseUrl,
        username: apiDraft.username.trim(),
        password: apiDraft.password,
        remoteProjectId: apiRemoteProjectId,
        modelId: apiModelId,
        maxWorkers,
        aspectRatio: apiDraft.aspectRatio,
        imageSize: apiDraft.imageSize,
        operation: apiOperation,
        ...(apiOperation === "generate" ? { promptTemplates: apiPromptTemplates! } : {}),
        ...(apiOperation === "directory_redraw" ? {
          sourceSelectionToken: apiSourceFolder!.selectionToken,
          outputSelectionToken: apiOutputFolder!.selectionToken,
          redrawPrompt: apiRedrawPrompt.trim(),
        } : {}),
      })
      if (!batchStartGate.current.isCurrent(startToken)) return
      const receipt = response?.data
      if (response?.ok !== true
        || receipt?.projectId !== requestedProjectId
        || receipt?.started !== true
        || !/^api-batch-[A-Za-z0-9-]{1,100}$/u.test(String(receipt?.jobId || ""))
        || !["starting", "running"].includes(receipt?.status)
        || !Number.isFinite(Date.parse(receipt?.startedAt))) {
        throw new Error(response?.error?.message || "任务没有成功启动")
      }
      setApiBatchStatus(receipt)
      onBackendChange("api")
      notify(apiOperation === "directory_redraw" ? "文件夹批量修改已受理，正在跟踪执行结果" : "Infinite Canvas API 批量出图已受理，正在跟踪执行结果")
      void watchApiBatch(requestedProjectId, receipt.jobId, apiOperation)
    } catch (error) {
      if (batchStartGate.current.isCurrent(startToken)) notify(safeMessage(error, "无限画板任务启动失败"), "error")
    } finally {
      if (batchStartInFlight.current === startToken) {
        batchStartInFlight.current = null
        setLoading(false)
      }
    }
  }

  return {
    activeApiPromptSheet, apiBatchStatus, apiCatalog, apiDraft, apiModelId, apiOperation, apiOutputFolder,
    apiPasswordVisible, apiPromptTemplates, apiRedrawPrompt, apiRemoteProjectId, apiSourceFolder,
    chooseApiDirectory, connectApiCatalog, setActiveApiPromptSheet, setApiDraft, setApiModelId,
    setApiOperation, setApiPasswordVisible, setApiPromptTemplates, setApiRedrawPrompt,
    setApiRemoteProjectId, startApiBatch,
  }
}

export type BatchApiStudio = ReturnType<typeof useBatchApiStudio>
