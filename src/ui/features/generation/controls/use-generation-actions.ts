import * as React from "react"

import { ASSETS, SHEETS } from "@/lib/asset-catalog"
import type { JsonRecord, Notify } from "@/lib/app-types"
import { safeMessage } from "@/lib/error-message"
import {
  generationBatchAdapter,
  generationCatalogAdapter,
  generationImagegenAdapter,
  generationProjectAdapter,
} from "@/features/generation/generation-adapters"
import { buildBuiltinBatchConfiguration } from "@/features/generation/configuration/batch-configuration.mjs"
import type { GenerationConfigurationController } from "@/features/generation/configuration/use-generation-configuration"
import type { ReferenceLibraryController } from "@/features/generation/configuration/use-reference-library"
import { preparedSnapshotIsCurrent } from "@/features/generation/controls/generation-command-state.mjs"
import type { GenerationPromptSource } from "@/features/generation/generation-contracts"
import type { ImagegenStatusController } from "@/features/generation/progress/use-imagegen-status"
import {
  advancePendingPreparation,
  preparationTaskIsActive,
  taskCanSeedPendingPreparation,
} from "@/features/generation/controls/preparation-task-state.mjs"

type Options = {
  activeTask: JsonRecord | null
  configuration: GenerationConfigurationController
  imagegenStatus: ImagegenStatusController
  notify: Notify
  projectId: string | null
  promptSource: GenerationPromptSource
  references: ReferenceLibraryController
  runTask: (action: string) => Promise<boolean>
}

type PendingPreparation = {
  baselineTaskId: string
  projectId: string
  revision: number
  taskId: string | null
}

export function useGenerationActions({ activeTask, configuration, imagegenStatus, notify, projectId, promptSource, references, runTask }: Options) {
  const { dispatch, stateRef } = configuration
  const [configurationBusy, setConfigurationBusy] = React.useState(false)
  const [queueBusy, setQueueBusy] = React.useState(false)
  const [classificationStopBusy, setClassificationStopBusy] = React.useState(false)
  const [handoffBusy, setHandoffBusy] = React.useState(false)
  const [discardQueueBusy, setDiscardQueueBusy] = React.useState(false)
  const saveInFlightRef = React.useRef(false)
  const queueInFlightRef = React.useRef(false)
  const handoffInFlightRef = React.useRef(false)
  const activeTaskRef = React.useRef(activeTask)
  activeTaskRef.current = activeTask
  const [pendingPreparation, setPendingPreparation] = React.useState<PendingPreparation | null>(null)
  const classificationBusy = Boolean(pendingPreparation) || preparationTaskIsActive(activeTask)

  React.useEffect(() => {
    setPendingPreparation(null)
  }, [projectId])

  React.useEffect(() => {
    const transition = advancePendingPreparation(pendingPreparation, activeTask)
    if (transition.pending !== pendingPreparation) setPendingPreparation(transition.pending)
    if (transition.outcome === "succeeded" && pendingPreparation) {
      dispatch({
        type: "PREPARE_CONFIRMED",
        projectId: pendingPreparation.projectId,
        revision: pendingPreparation.revision,
      })
      void imagegenStatus.refresh()
    }
  }, [activeTask, dispatch, imagegenStatus, pendingPreparation])

  const saveBatch = React.useCallback(async () => {
    const snapshot = stateRef.current
    if (!projectId || snapshot.projectId !== projectId || !snapshot.enabledSheets.length
      || snapshot.backend !== "builtin" || saveInFlightRef.current) return false
    const requestedProjectId = projectId
    const requestedRevision = snapshot.draftRevision
    saveInFlightRef.current = true
    setConfigurationBusy(true)
    try {
      const configurationValue = await buildBuiltinBatchConfiguration({
        assets: ASSETS,
        builtinConcurrency: snapshot.builtinConcurrency,
        customFieldsBySheet: snapshot.customFieldsBySheet,
        enabledSheets: snapshot.enabledSheets,
        generationLimit: snapshot.generationLimit,
        promptSource,
        referenceModeBySheet: snapshot.referenceModeBySheet,
        references: references.references,
        resolvePrompt: generationCatalogAdapter.resolve.bind(generationCatalogAdapter),
        selectedReferenceIdsBySheet: snapshot.selectedReferenceIdsBySheet,
        sheets: SHEETS,
        style: snapshot.style,
      })
      if (stateRef.current.projectId !== requestedProjectId || stateRef.current.draftRevision !== requestedRevision) {
        notify("批次配置在解析期间发生了变化；旧解析结果未写入，请重新保存当前配置", "warning")
        return false
      }
      await generationBatchAdapter.saveBuiltinBatch({ projectId: requestedProjectId, configuration: configurationValue })
      if (stateRef.current.projectId !== requestedProjectId || stateRef.current.draftRevision !== requestedRevision) {
        notify("批次配置已写入启动时的快照，但当前界面已有新修改；请再次保存后再建立队列", "warning")
        return false
      }
      dispatch({ type: "SAVE_CONFIRMED", projectId: requestedProjectId, revision: requestedRevision })
      notify("批量出图配置已写入当前项目")
      await imagegenStatus.refresh()
      return true
    } catch (error) {
      notify(safeMessage(error, "批量配置保存失败"), "error")
      return false
    } finally {
      saveInFlightRef.current = false
      setConfigurationBusy(false)
    }
  }, [dispatch, imagegenStatus, notify, projectId, promptSource, references.references, stateRef])

  const saveAndRunQueueAction = React.useCallback(async (forceSelected = false) => {
    if (queueInFlightRef.current || pendingPreparation || preparationTaskIsActive(activeTaskRef.current)) {
      notify("当前分类与队列准备仍在运行，请等待完成后再重试", "warning")
      return false
    }
    const snapshot = stateRef.current
    const requestedProjectId = projectId
    const requestedRevision = snapshot.draftRevision
    const taskBeforeStart = activeTaskRef.current
    const baselineTaskId = String(taskBeforeStart?.taskId ?? "")
    queueInFlightRef.current = true
    setQueueBusy(true)
    try {
      if (!(await saveBatch())) return false
      if (!requestedProjectId || stateRef.current.projectId !== requestedProjectId) {
        notify("项目已切换；原项目配置已保存，但没有在新项目误建队列", "warning")
        return false
      }
      if (forceSelected) {
        const invalidated = await generationBatchAdapter.invalidateSelectedClassification({ projectId: requestedProjectId })
        dispatch({ type: "PREPARE_STARTED", projectId: requestedProjectId, revision: requestedRevision })
        notify(`已清除所选类别的 ${invalidated.invalidatedCount} 项判断缓存`)
      }
      if (stateRef.current.projectId !== requestedProjectId
        || stateRef.current.draftRevision !== requestedRevision) {
        notify("批次配置在准备队列前已有新修改；旧快照未继续建队，请重新保存当前配置", "warning")
        return false
      }
      const started = await runTask("classify-prompt-branches")
      if (started) {
        if (!forceSelected) dispatch({
          type: "PREPARE_STARTED", projectId: requestedProjectId, revision: requestedRevision,
        })
        const latestTask = activeTaskRef.current
        const latestTaskId = String(latestTask?.taskId ?? "")
        const canBindCurrentTask = taskCanSeedPendingPreparation(latestTask, baselineTaskId)
        setPendingPreparation({
          baselineTaskId,
          projectId: requestedProjectId,
          revision: requestedRevision,
          taskId: canBindCurrentTask ? latestTaskId : null,
        })
      }
      return started
    } catch (error) {
      notify(safeMessage(error, forceSelected ? "无法重新判断所选类别" : "无法准备所选类别"), "error")
      return false
    } finally {
      queueInFlightRef.current = false
      setQueueBusy(false)
    }
  }, [dispatch, notify, pendingPreparation, projectId, runTask, saveBatch, stateRef])

  const waitForReady = React.useCallback(async (requestedProjectId: string, requestedRevision: number) => {
    const deadline = Date.now() + 60_000
    while (Date.now() < deadline) {
      const next = await imagegenStatus.refresh()
      if (!preparedSnapshotIsCurrent({
        projectId: requestedProjectId,
        revision: requestedRevision,
        state: stateRef.current,
      })) {
        notify("等待队列就绪期间批次配置已变化；没有派发旧配置，请重新准备当前类别", "warning")
        return false
      }
      if (next?.status === "ready") return true
      if (next?.status === "active") {
        notify("当前项目已有出图任务在运行，已停止重复派发", "warning")
        return false
      }
      await new Promise((resolve) => window.setTimeout(resolve, 500))
    }
    notify("当前类别的出图队列仍在建立，尚未派发 ImageGen；请稍后重试", "warning")
    return false
  }, [imagegenStatus, notify, stateRef])

  const dispatchReadyHandoff = React.useCallback(async () => {
    if (!projectId) return false
    const prepared = await generationImagegenAdapter.prepare({ projectId })
    notify(prepared.sessionDispatched
      ? "交接指令已自动发送，正在等待项目调度会话接管"
      : prepared.codexOpened
        ? "自动发送未成功；交接指令仍在剪贴板中，也可以点击“重新尝试接管”"
        : "未能打开 Codex；交接指令仍在剪贴板中，也可以点击“重新尝试接管”",
    prepared.sessionDispatched ? "good" : "warning")
    await imagegenStatus.refresh()
    return prepared.sessionDispatched
  }, [imagegenStatus, notify, projectId])

  const prepareImagegen = React.useCallback(async () => {
    const snapshot = stateRef.current
    if (!projectId || snapshot.projectId !== projectId || handoffInFlightRef.current) return
    const requestedRevision = snapshot.draftRevision
    if (!preparedSnapshotIsCurrent({ projectId, revision: requestedRevision, state: snapshot })) {
      notify("当前选择尚未准备为正式队列；请先点击“保存并准备所选类别”", "warning")
      return
    }
    handoffInFlightRef.current = true
    setHandoffBusy(true)
    try {
      if (!(await waitForReady(projectId, requestedRevision))) return
      const current = stateRef.current
      if (!preparedSnapshotIsCurrent({ projectId, revision: requestedRevision, state: current })) {
        notify("等待队列就绪期间批次配置已变化；没有派发旧配置，请重新准备当前类别", "warning")
        return
      }
      // Start and resume intentionally share the existing prepare protocol.
      await dispatchReadyHandoff()
    } catch (error) {
      notify(safeMessage(error, "当前类别队列未就绪，未派发 ImageGen"), "warning")
    } finally {
      handoffInFlightRef.current = false
      setHandoffBusy(false)
    }
  }, [dispatchReadyHandoff, notify, projectId, stateRef, waitForReady])

  const retryImagegenHandoff = React.useCallback(async () => {
    if (!projectId || stateRef.current.projectId !== projectId || handoffInFlightRef.current) return false
    handoffInFlightRef.current = true
    setHandoffBusy(true)
    try {
      const current = await imagegenStatus.refresh()
      if (current?.reasonCode !== "HANDOFF_PENDING") {
        notify("当前派发状态已经变化，请按最新队列状态继续", "warning")
        return false
      }
      await generationImagegenAdapter.cancel({ projectId })
      const ready = await imagegenStatus.refresh()
      if (ready?.status !== "ready") {
        notify("旧交接已安全撤销，但队列尚未恢复就绪；请按最新状态重试", "warning")
        return false
      }
      return await dispatchReadyHandoff()
    } catch (error) {
      notify(safeMessage(error, "重新尝试 Codex 接管失败；队列与已完成资产均未重建"), "error")
      return false
    } finally {
      handoffInFlightRef.current = false
      setHandoffBusy(false)
    }
  }, [dispatchReadyHandoff, imagegenStatus, notify, projectId, stateRef])

  const stopClassification = React.useCallback(async () => {
    const task = activeTaskRef.current
    const taskId = String(task?.taskId ?? "").trim()
    if (!projectId || stateRef.current.projectId !== projectId || !taskId
      || !preparationTaskIsActive(task) || classificationStopBusy) return false
    setClassificationStopBusy(true)
    try {
      await generationProjectAdapter.pauseTask({ projectId, taskId })
      setPendingPreparation(null)
      notify("停止请求已发送；后台正在回滚原队列，已完成的分类断点会保留", "warning")
      return true
    } catch (error) {
      notify(safeMessage(error, "停止提示词分支判断失败"), "error")
      return false
    } finally {
      setClassificationStopBusy(false)
    }
  }, [classificationStopBusy, notify, projectId, stateRef])

  const runHandoffCommand = React.useCallback(async (command: "pause" | "cancel") => {
    if (!projectId || stateRef.current.projectId !== projectId || handoffInFlightRef.current) return
    handoffInFlightRef.current = true
    setHandoffBusy(true)
    try {
      await generationImagegenAdapter[command]({ projectId })
      notify(command === "pause"
        ? "已暂停本次内置出图派发；已完成图片和剩余队列均已保留"
        : "已取消本次内置出图派发；已完成图片和剩余队列均已保留，现在可以直接继续出图", "warning")
      await imagegenStatus.refresh()
    } catch (error) {
      notify(safeMessage(error, command === "pause" ? "内置出图暂停失败" : "内置出图取消失败"), "error")
    } finally {
      handoffInFlightRef.current = false
      setHandoffBusy(false)
    }
  }, [imagegenStatus, notify, projectId, stateRef])

  const discardCurrentQueue = React.useCallback(async () => {
    if (!projectId || stateRef.current.projectId !== projectId || discardQueueBusy) return false
    setDiscardQueueBusy(true)
    try {
      const current = await imagegenStatus.refresh()
      if (["HANDOFF_PENDING", "ACTIVE_STATE_UNOWNED"].includes(String(current?.reasonCode ?? ""))) {
        await generationImagegenAdapter.cancel({ projectId })
      }
      await generationImagegenAdapter.discardQueue({ projectId })
      dispatch({ type: "QUEUE_DISCARDED", projectId })
      notify("当前队列已取消；已生成图片和历史进度均已保留，重新建立队列后才能继续", "warning")
      await imagegenStatus.refresh()
      return true
    } catch (error) {
      notify(safeMessage(error, "取消当前队列失败"), "error")
      return false
    } finally {
      setDiscardQueueBusy(false)
    }
  }, [discardQueueBusy, dispatch, imagegenStatus, notify, projectId, stateRef])

  return {
    cancelImagegen: () => runHandoffCommand("cancel"),
    classificationStopBusy,
    configurationBusy,
    discardCurrentQueue,
    discardQueueBusy,
    handoffBusy,
    pauseImagegen: () => runHandoffCommand("pause"),
    prepareImagegen,
    retryImagegenHandoff,
    queueBusy: queueBusy || classificationBusy,
    reclassifyAndBuildFinalQueue: () => saveAndRunQueueAction(true),
    saveAndUpdateFinalQueue: () => saveAndRunQueueAction(false),
    saveBatch,
    stopClassification,
  }
}

export type GenerationActionsController = ReturnType<typeof useGenerationActions>
