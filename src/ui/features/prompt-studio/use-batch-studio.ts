import * as React from "react"

import { buildBuiltinBatchConfiguration } from "@/features/prompt-studio/batch-configuration.mjs"
import { useBatchApiStudio } from "@/features/prompt-studio/use-batch-api-studio"
import {
  ASSETS,
  SHEETS,
} from "@/features/workbench/workbench-constants"
import {
  JsonRecord,
  ToastState,
} from "@/features/workbench/workbench-types"
import {
  batchAdapter,
  catalogAdapter,
  imagegenAdapter,
} from "@/features/workbench/workbench-adapters"
import {
  blankCustomReferenceFields,
  blankReferenceModes,
  blankReferenceSelections,
  readLegacyBatchCustomFields,
  writeBatchCustomFields,
} from "@/features/prompt-studio/batch-custom-fields"
import {
  safeMessage,
} from "@/features/workbench/workbench-utils"
import {
  usePromptPresets,
} from "@/features/prompt-studio/prompt-preset-store"
import { createLatestRequestGate } from "@/services/latest-request-gate.mjs"

type UseBatchStudioOptions = {
  notify: (message: string, tone?: ToastState["tone"]) => void
  projectId: string | null
  runTask: (action: string) => Promise<boolean>
}

export function useBatchStudio({ notify, projectId, runTask }: UseBatchStudioOptions) {
  const { activePreset } = usePromptPresets()
  const [style, setStyle] = React.useState("anime")
  const [backend, setBackend] = React.useState("builtin")
  const [generationLimit, setGenerationLimit] = React.useState("5")
  const [builtinConcurrency, setBuiltinConcurrency] = React.useState("3")
  const [enabledSheets, setEnabledSheets] = React.useState<string[]>([...SHEETS])
  const [activeSheet, setActiveSheet] = React.useState<string>("角色")
  const [referenceModeBySheet, setReferenceModeBySheet] = React.useState<Record<string, string>>(blankReferenceModes)
  const [references, setReferences] = React.useState<JsonRecord[]>([])
  const [selectedReferenceIdsBySheet, setSelectedReferenceIdsBySheet] = React.useState<Record<string, string[]>>(blankReferenceSelections)
  const [customFieldsBySheet, setCustomFieldsBySheet] = React.useState<JsonRecord>(blankCustomReferenceFields)
  const [previewReferenceId, setPreviewReferenceId] = React.useState<string | null>(null)
  const [loading, setLoading] = React.useState(false)
  const [handoff, setHandoff] = React.useState<JsonRecord | null>(null)
  const uploadRef = React.useRef<HTMLInputElement>(null)
  const uploadInFlightRef = React.useRef(false)
  const uploadContextRef = React.useRef({ projectId, style, activeSheet })
  const customFieldsLoadGeneration = React.useRef(0)
  const savedBatchLoadGate = React.useRef(createLatestRequestGate())
  const batchConfigGeneration = React.useRef(0)
  const builtQueueConfigGeneration = React.useRef<number | null>(null)
  const batchConfigurationDirty = React.useRef(false)
  const activePresetKey = React.useRef<string | null>(null)
  const batchSaveInFlight = React.useRef(false)
  const [customFieldsReadyKey, setCustomFieldsReadyKey] = React.useState<string | null>(null)
  const apiStudio = useBatchApiStudio({ backend, notify, onBackendChange: setBackend, projectId, setLoading })

  const markBatchConfigurationEdited = React.useCallback(() => {
    batchConfigGeneration.current += 1
    builtQueueConfigGeneration.current = null
    batchConfigurationDirty.current = true
    savedBatchLoadGate.current.invalidate()
  }, [])

  React.useEffect(() => {
    uploadContextRef.current = { projectId, style, activeSheet }
  }, [activeSheet, projectId, style])

  const reloadReferences = React.useCallback(async () => {
    if (!projectId) return
    const requestedProjectId = projectId
    try {
      const entries = await batchAdapter.listReferences({ projectId: requestedProjectId })
      if (uploadContextRef.current.projectId !== requestedProjectId) return
      batchConfigGeneration.current += 1
      setReferences(entries)
    } catch (error) {
      notify(safeMessage(error, "参考图读取失败"), "error")
    }
  }, [notify, projectId])

  const reloadHandoff = React.useCallback(async () => {
    if (!projectId) return
    const requestedProjectId = projectId
    try {
      const next = await imagegenAdapter.getStatus({ projectId: requestedProjectId })
      if (uploadContextRef.current.projectId === requestedProjectId) setHandoff(next)
    }
    catch { if (uploadContextRef.current.projectId === requestedProjectId) setHandoff(null) }
  }, [projectId])

  const reloadSavedBatch = React.useCallback(async () => {
    if (!projectId) return
    const requestedProjectId = projectId
    const token = savedBatchLoadGate.current.begin()
    try {
      const saved = await batchAdapter.getBuiltinBatch({ projectId: requestedProjectId })
      if (!savedBatchLoadGate.current.isCurrent(token) || uploadContextRef.current.projectId !== requestedProjectId) return
      if (!saved) return
      batchConfigGeneration.current += 1
      setStyle(saved.styleId)
      setGenerationLimit(String(saved.generationLimit))
      setBuiltinConcurrency(String(saved.builtinConcurrency ?? 3))
      setEnabledSheets(saved.enabledSheets)
      const restoredSelections = { ...blankReferenceSelections(), ...(saved.selectedReferenceIdsBySheet ?? {}) }
      setSelectedReferenceIdsBySheet(restoredSelections)
      setReferenceModeBySheet(Object.fromEntries(SHEETS.map((sheet) => [
        sheet,
        restoredSelections[sheet]?.length
          ? String(saved.referenceModeBySheet[sheet] ?? "style").replaceAll("_", "-")
          : "none",
      ])))
    } catch (error) {
      if (savedBatchLoadGate.current.isCurrent(token)) notify(safeMessage(error, "已保存的批次配置读取失败"), "warning")
    }
  }, [notify, projectId])

  React.useEffect(() => {
    savedBatchLoadGate.current.invalidate()
    batchConfigGeneration.current += 1
    builtQueueConfigGeneration.current = null
    batchConfigurationDirty.current = false
    activePresetKey.current = null
    setSelectedReferenceIdsBySheet(blankReferenceSelections())
    setReferenceModeBySheet(blankReferenceModes())
    setCustomFieldsBySheet(blankCustomReferenceFields())
    setCustomFieldsReadyKey(null)
    setPreviewReferenceId(null)
    void reloadReferences()
    void reloadHandoff()
  }, [projectId, reloadHandoff, reloadReferences])
  React.useEffect(() => {
    void reloadSavedBatch()
    return () => savedBatchLoadGate.current.invalidate()
  }, [reloadSavedBatch])

  React.useEffect(() => {
    const nextKey = `${activePreset?.id ?? ""}|${activePreset?.revision ?? ""}`
    if (activePresetKey.current !== null && activePresetKey.current !== nextKey) {
      markBatchConfigurationEdited()
    }
    activePresetKey.current = nextKey
  }, [activePreset?.id, activePreset?.revision, markBatchConfigurationEdited])

  React.useEffect(() => {
    if (!projectId) return
    const timer = window.setInterval(() => { void reloadHandoff() }, 2_000)
    return () => window.clearInterval(timer)
  }, [projectId, reloadHandoff])

  React.useEffect(() => {
    const generation = ++customFieldsLoadGeneration.current
    const key = projectId ? `${projectId}|${style}` : null
    setCustomFieldsReadyKey(null)
    if (!projectId || !key) {
      setCustomFieldsBySheet(blankCustomReferenceFields())
      return
    }
    const legacy = readLegacyBatchCustomFields(projectId, style)
    let active = true
    void batchAdapter.getBuiltinBatchDraft({ projectId, styleId: style }).then((draft: JsonRecord | null) => {
      if (!active || customFieldsLoadGeneration.current !== generation) return
      batchConfigGeneration.current += 1
      setCustomFieldsBySheet(draft?.customFieldsBySheet ?? legacy.fields)
      setCustomFieldsReadyKey(key)
    }).catch((error: unknown) => {
      if (!active || customFieldsLoadGeneration.current !== generation) return
      batchConfigGeneration.current += 1
      setCustomFieldsBySheet(legacy.fields)
      setCustomFieldsReadyKey(key)
      notify(safeMessage(error, "项目批次草稿读取失败，已暂用旧版本地草稿"), "warning")
    })
    return () => { active = false }
  }, [notify, projectId, style])

  React.useEffect(() => {
    const key = projectId ? `${projectId}|${style}` : null
    if (!projectId || !key || customFieldsReadyKey !== key) return
    writeBatchCustomFields(projectId, style, customFieldsBySheet)
    const timer = window.setTimeout(() => {
      void batchAdapter.saveBuiltinBatchDraft({ projectId, styleId: style, customFieldsBySheet })
        .catch((error: unknown) => notify(safeMessage(error, "项目批次草稿保存失败"), "warning"))
    }, 350)
    return () => window.clearTimeout(timer)
  }, [customFieldsBySheet, customFieldsReadyKey, notify, projectId, style])

  const visibleReferences = references.filter((entry) => entry.styleId === style && entry.sheetName === activeSheet)
  const selectedReferenceIds = selectedReferenceIdsBySheet[activeSheet] ?? []
  const activePreviewReference = visibleReferences.find((entry) => entry.referenceId === previewReferenceId)
    ?? visibleReferences.find((entry) => selectedReferenceIds.includes(entry.referenceId))
    ?? visibleReferences[0]
    ?? null

  const changeStyle = (value: string) => {
    markBatchConfigurationEdited()
    setStyle(value)
    setSelectedReferenceIdsBySheet(blankReferenceSelections())
    setReferenceModeBySheet(blankReferenceModes())
    setCustomFieldsBySheet(blankCustomReferenceFields())
    setCustomFieldsReadyKey(null)
    setPreviewReferenceId(null)
  }
  const changeReferenceMode = (value: string) => {
    markBatchConfigurationEdited()
    setReferenceModeBySheet((current) => ({ ...current, [activeSheet]: value }))
    if (value === "none") setSelectedReferenceIdsBySheet((current) => ({ ...current, [activeSheet]: [] }))
  }
  const toggleSheet = (sheet: string, checked: boolean) => {
    markBatchConfigurationEdited()
    setEnabledSheets((current) => checked ? SHEETS.filter((item) => current.includes(item) || item === sheet) : current.filter((item) => item !== sheet))
  }
  const toggleReferenceSelection = (referenceId: string, checked: boolean) => {
    markBatchConfigurationEdited()
    const nextIds = checked
      ? [...new Set([...selectedReferenceIds, referenceId])]
      : selectedReferenceIds.filter((id) => id !== referenceId)
    setSelectedReferenceIdsBySheet((current) => ({ ...current, [activeSheet]: nextIds }))
    if (checked && referenceModeBySheet[activeSheet] === "none") {
      setReferenceModeBySheet((current) => ({ ...current, [activeSheet]: "style" }))
    } else if (!nextIds.length) {
      setReferenceModeBySheet((current) => ({ ...current, [activeSheet]: "none" }))
    }
    if (checked) setPreviewReferenceId(referenceId)
  }

  const uploadReferences = async (files: FileList | File[]) => {
    const pendingFiles = Array.from(files)
    if (!projectId || !pendingFiles.length) return
    if (uploadInFlightRef.current) {
      notify("上一批参考图仍在上传，请稍候", "warning")
      return
    }
    markBatchConfigurationEdited()
    uploadInFlightRef.current = true
    const context = { projectId, style, activeSheet }
    const uploaded: JsonRecord[] = []
    const failed: { file: File; error: unknown }[] = []
    setLoading(true)
    try {
      for (const file of pendingFiles) {
        try {
          uploaded.push(await batchAdapter.uploadReference({
            projectId: context.projectId,
            styleId: context.style,
            sheetName: context.activeSheet,
            file,
          }))
        } catch (error) {
          failed.push({ file, error })
        }
      }
      const latestContext = uploadContextRef.current
      if (latestContext.projectId !== context.projectId) return
      await reloadReferences()
      if (uploaded.length && latestContext.style === context.style) {
        const uploadedIds = uploaded.map((entry) => entry.referenceId)
        setReferenceModeBySheet((current) => ({
          ...current,
          [context.activeSheet]: current[context.activeSheet] === "none" ? "style" : current[context.activeSheet],
        }))
        setSelectedReferenceIdsBySheet((current) => ({
          ...current,
          [context.activeSheet]: [...new Set([...(current[context.activeSheet] ?? []), ...uploadedIds])],
        }))
        if (latestContext.activeSheet === context.activeSheet) setPreviewReferenceId(uploaded.at(-1)!.referenceId)
      }
      if (failed.length) {
        const details = failed.slice(0, 3).map(({ file, error }) => `${file.name}（${safeMessage(error, "上传失败")}）`).join("、")
        const suffix = failed.length > 3 ? `等 ${failed.length} 张` : ""
        notify(`参考图成功 ${uploaded.length} 张，失败 ${failed.length} 张：${details}${suffix}`, uploaded.length ? "warning" : "error")
      } else {
        notify(`${pendingFiles.length} 张参考图已添加到${context.activeSheet}`)
      }
    } finally {
      uploadInFlightRef.current = false
      setLoading(false)
      if (uploadRef.current) uploadRef.current.value = ""
    }
  }

  const removeReference = async (referenceId: string) => {
    if (!projectId) return
    markBatchConfigurationEdited()
    const removedSheet = references.find((entry) => entry.referenceId === referenceId)?.sheetName
    const removesLastSelected = Boolean(removedSheet)
      && (selectedReferenceIdsBySheet[removedSheet] ?? []).includes(referenceId)
      && (selectedReferenceIdsBySheet[removedSheet] ?? []).length === 1
    setLoading(true)
    try {
      await batchAdapter.removeReference({ projectId, referenceId })
      setSelectedReferenceIdsBySheet((current) => Object.fromEntries(Object.entries(current).map(([sheet, ids]) => [sheet, ids.filter((id) => id !== referenceId)])))
      if (removedSheet && removesLastSelected) setReferenceModeBySheet((current) => ({ ...current, [removedSheet]: "none" }))
      setPreviewReferenceId((current) => current === referenceId ? null : current)
      await reloadReferences()
      notify("参考图已删除")
    } catch (error) {
      notify(safeMessage(error, "参考图删除失败"), "error")
    } finally { setLoading(false) }
  }

  const saveBatch = async () => {
    if (!projectId || !enabledSheets.length || backend !== "builtin" || batchSaveInFlight.current) return false
    const requestedProjectId = projectId
    const requestedGeneration = batchConfigGeneration.current
    batchSaveInFlight.current = true
    setLoading(true)
    try {
      const configuration = await buildBuiltinBatchConfiguration({
        assets: ASSETS,
        builtinConcurrency,
        customFieldsBySheet,
        enabledSheets,
        generationLimit,
        promptTemplates: activePreset?.templates,
        promptPresetId: activePreset?.id ?? "workspace",
        referenceModeBySheet,
        references,
        resolvePrompt: catalogAdapter.resolve.bind(catalogAdapter),
        selectedReferenceIdsBySheet,
        sheets: SHEETS,
        style,
      })
      if (uploadContextRef.current.projectId !== requestedProjectId
        || batchConfigGeneration.current !== requestedGeneration) {
        notify("批次配置在解析期间发生了变化；旧解析结果未写入，请重新保存当前配置", "warning")
        return false
      }
      await batchAdapter.saveBuiltinBatch({ projectId: requestedProjectId, configuration })
      if (uploadContextRef.current.projectId !== requestedProjectId
        || batchConfigGeneration.current !== requestedGeneration) {
        notify("批次配置已写入启动时的快照，但当前界面已有新修改；请再次保存后再建立队列", "warning")
        return false
      }
      notify("批量出图配置已写入当前项目")
      await reloadHandoff()
      return true
    } catch (error) {
      notify(safeMessage(error, "批量配置保存失败"), "error")
      return false
    } finally {
      batchSaveInFlight.current = false
      setLoading(false)
    }
  }

  const saveAndRunQueueAction = async (
    action: "build-builtin-queue" | "classify-prompt-branches",
    { forceSelected = false } = {},
  ) => {
    const requestedProjectId = projectId
    const requestedGeneration = batchConfigGeneration.current
    if (!(await saveBatch())) return false
    if (uploadContextRef.current.projectId !== requestedProjectId) {
      notify("项目已切换；原项目配置已保存，但没有在新项目误建队列", "warning")
      return false
    }
    if (forceSelected) {
      try {
        const invalidated = await batchAdapter.invalidateSelectedClassification({ projectId: requestedProjectId })
        notify(`已清除所选类别的 ${invalidated.invalidatedCount} 项判断缓存`)
      } catch (error) {
        notify(safeMessage(error, "无法重新判断所选类别"), "error")
        return false
      }
    }
    const started = await runTask(action)
    if (started && batchConfigGeneration.current === requestedGeneration) {
      builtQueueConfigGeneration.current = requestedGeneration
      batchConfigurationDirty.current = false
    }
    return started
  }

  const saveAndUpdateFinalQueue = async () => {
    if (!projectId) return false
    // Every save is a preparation pass for the current selection.  The
    // server's per-item fingerprints decide what can be reused; the presence
    // of an older queue must never suppress branch/placeholder preparation.
    return saveAndRunQueueAction("classify-prompt-branches")
  }

  const reclassifyAndBuildFinalQueue = async () => saveAndRunQueueAction(
    "classify-prompt-branches",
    { forceSelected: true },
  )

  const waitForImagegenReady = async (requestedProjectId: string) => {
    const deadline = Date.now() + 60_000
    while (Date.now() < deadline) {
      const next = await imagegenAdapter.getStatus({ projectId: requestedProjectId })
      if (uploadContextRef.current.projectId !== requestedProjectId) return false
      setHandoff(next)
      if (next.status === "ready") return true
      if (next.status === "active") {
        notify("当前项目已有出图任务在运行，已停止重复派发", "warning")
        return false
      }
      await new Promise((resolve) => window.setTimeout(resolve, 500))
    }
    notify("当前类别的出图队列仍在建立，尚未派发 ImageGen；请稍后重试", "warning")
    return false
  }

  const prepareImagegen = async () => {
    if (!projectId) return
    const requestedProjectId = projectId
    if (batchConfigurationDirty.current) {
      notify("当前选择尚未准备为正式队列；请先点击“保存并准备所选类别”", "warning")
      return
    }
    setLoading(true)
    try {
      if (!(await waitForImagegenReady(requestedProjectId))) return
      const prepared = await imagegenAdapter.prepare({ projectId: requestedProjectId })
      notify(prepared.sessionDispatched
        ? "已按当前类别创建 Codex 出图任务并发送交接指令"
        : prepared.codexOpened
          ? "自动派发未完成；交接指令已复制，请在已打开的 Codex 新任务中粘贴"
          : "自动派发未完成；交接指令已复制，请手动打开 Codex 并粘贴",
      prepared.sessionDispatched ? "good" : "warning")
      await reloadHandoff()
    } catch (error) {
      notify(safeMessage(error, "当前类别队列未就绪，未派发 ImageGen"), "warning")
    } finally { setLoading(false) }
  }

  const pauseImagegen = async () => {
    if (!projectId) return
    setLoading(true)
    try {
      await imagegenAdapter.pause({ projectId })
      notify("已暂停本次内置出图派发；已完成图片和剩余队列均已保留", "warning")
      await reloadHandoff()
    } catch (error) {
      notify(safeMessage(error, "内置出图暂停失败"), "error")
    } finally { setLoading(false) }
  }

  const cancelImagegen = async () => {
    if (!projectId) return
    setLoading(true)
    try {
      await imagegenAdapter.cancel({ projectId })
      notify("已取消本次内置出图派发；已完成图片保留，现在可以重新保存并按当前类别建队", "warning")
      await reloadHandoff()
    } catch (error) {
      notify(safeMessage(error, "内置出图取消失败"), "error")
    } finally { setLoading(false) }
  }

  const builtinStudio = {
    activePreviewReference, activeSheet, changeReferenceMode, customFieldsBySheet, enabledSheets,
    cancelImagegen, imagegenReady: handoff?.status === "ready" && !batchConfigurationDirty.current,
    loading, pauseImagegen, prepareImagegen, projectId, reclassifyAndBuildFinalQueue, referenceModeBySheet, removeReference,
    saveAndUpdateFinalQueue, saveBatch, selectedReferenceIds, setActiveSheet,
    setCustomFieldsBySheet: ((value) => {
      markBatchConfigurationEdited()
      setCustomFieldsBySheet(value)
    }) as React.Dispatch<React.SetStateAction<JsonRecord>>,
    setPreviewReferenceId,
    style, toggleReferenceSelection, toggleSheet, uploadRef, uploadReferences, visibleReferences,
  }

  return {
    apiStudio, backend, builtinConcurrency, builtinStudio, changeStyle, generationLimit, handoff, loading,
    setBackend,
    setGenerationLimit: (value: React.SetStateAction<string>) => {
      markBatchConfigurationEdited()
      setGenerationLimit(value)
    },
    setBuiltinConcurrency: (value: React.SetStateAction<string>) => {
      markBatchConfigurationEdited()
      setBuiltinConcurrency(value)
    },
    style,
  }
}

export type BatchStudioController = ReturnType<typeof useBatchStudio>
