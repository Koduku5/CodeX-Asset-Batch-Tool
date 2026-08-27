import * as React from "react"

import { ASSETS, SHEETS } from "@/lib/asset-catalog"
import type { Notify } from "@/lib/app-types"
import { safeMessage } from "@/lib/error-message"
import {
  generationBatchAdapter,
  generationCatalogAdapter,
  generationRunAdapter,
} from "@/features/generation/generation-adapters"
import { buildBuiltinBatchConfiguration } from "@/features/generation/configuration/batch-configuration.mjs"
import type { GenerationConfigurationController } from "@/features/generation/configuration/use-generation-configuration"
import type { ReferenceLibraryController } from "@/features/generation/configuration/use-reference-library"
import type { GenerationPromptSource } from "@/features/generation/generation-contracts"

type RunStatusController = {
  refresh: () => Promise<Record<string, unknown> | null>
  status: Record<string, unknown> | null
}

type Options = {
  configuration: GenerationConfigurationController
  notify: Notify
  projectId: string | null
  promptSource: GenerationPromptSource
  references: ReferenceLibraryController
  runStatus: RunStatusController
}

export function useGenerationActions({
  configuration,
  notify,
  projectId,
  promptSource,
  references,
  runStatus,
}: Options) {
  const { dispatch, stateRef } = configuration
  const [configurationBusy, setConfigurationBusy] = React.useState(false)
  const [runBusy, setRunBusy] = React.useState(false)
  const actionInFlight = React.useRef(false)

  const saveBatch = React.useCallback(async (
    completionPolicy: "incremental" | "rebuild" = "incremental",
    deferred = false,
  ) => {
    const snapshot = stateRef.current
    if (!projectId || snapshot.projectId !== projectId || !snapshot.enabledSheets.length
      || snapshot.backend !== "builtin") return null
    const requestedProjectId = projectId
    const requestedRevision = snapshot.draftRevision
    setConfigurationBusy(true)
    try {
      const configurationValue = await buildBuiltinBatchConfiguration({
        assets: ASSETS,
        builtinConcurrency: snapshot.builtinConcurrency,
        completionPolicy,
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
      if (stateRef.current.projectId !== requestedProjectId
        || stateRef.current.draftRevision !== requestedRevision) {
        notify("批次配置在解析期间发生了变化；旧解析结果未写入", "warning")
        return null
      }
      const saved = await generationBatchAdapter.saveBuiltinBatch({
        projectId: requestedProjectId,
        configuration: configurationValue,
        deferred,
      })
      if (stateRef.current.projectId !== requestedProjectId
        || stateRef.current.draftRevision !== requestedRevision) {
        notify("配置已保存，但界面又有新修改；没有启动旧快照", "warning")
        return null
      }
      dispatch({ type: "SAVE_CONFIRMED", projectId: requestedProjectId, revision: requestedRevision })
      return { projectId: requestedProjectId, revision: requestedRevision, preset: saved }
    } catch (error) {
      notify(safeMessage(error, "批量配置保存失败"), "error")
      return null
    } finally {
      setConfigurationBusy(false)
    }
  }, [dispatch, notify, projectId, promptSource, references.references, stateRef])

  const startTask = React.useCallback(async (
    mode: "reuse-or-build" | "reclassify-selected",
  ) => {
    if (actionInFlight.current) return false
    actionInFlight.current = true
    setRunBusy(true)
    try {
      const phase = String(runStatus.status?.phase ?? "idle")
      const deferRebuild = mode === "reclassify-selected"
        && !["idle", "completed", "cancelled", "attention-required"].includes(phase)
      const saved = await saveBatch(
        mode === "reclassify-selected" ? "rebuild" : "incremental",
        deferRebuild,
      )
      if (!saved) return false
      dispatch({ type: "PREPARE_STARTED", projectId: saved.projectId, revision: saved.revision })
      await generationRunAdapter.start({
        projectId: saved.projectId,
        mode,
        expectedPresetConfirmedAt: String(saved.preset.confirmedAt),
      })
      notify(mode === "reclassify-selected"
        ? "重判任务已接管：当前项目收尾后会重新判断并自动出图"
        : "任务已开始：队列就绪后会自动接管并出图")
      await runStatus.refresh()
      return true
    } catch (error) {
      notify(safeMessage(error, mode === "reclassify-selected"
        ? "重新判断任务启动失败"
        : "内置出图任务启动失败"), "error")
      return false
    } finally {
      actionInFlight.current = false
      setRunBusy(false)
    }
  }, [dispatch, notify, projectId, runStatus, saveBatch, stateRef])

  const continueTask = React.useCallback(async () => {
    if (!projectId || actionInFlight.current) return false
    actionInFlight.current = true
    setRunBusy(true)
    try {
      await generationRunAdapter.continueRun({ projectId })
      notify("任务已继续；系统会沿用原队列并自动恢复")
      await runStatus.refresh()
      return true
    } catch (error) {
      notify(safeMessage(error, "继续任务失败"), "error")
      return false
    } finally {
      actionInFlight.current = false
      setRunBusy(false)
    }
  }, [notify, projectId, runStatus])

  const pauseTask = React.useCallback(async () => {
    if (!projectId || actionInFlight.current) return false
    actionInFlight.current = true
    setRunBusy(true)
    try {
      await generationRunAdapter.pause({ projectId })
      notify("暂停意图已保存；当前最多 4 个在途项目收尾后不会再领取新项", "warning")
      await runStatus.refresh()
      return true
    } catch (error) {
      notify(safeMessage(error, "暂停任务失败"), "error")
      return false
    } finally {
      actionInFlight.current = false
      setRunBusy(false)
    }
  }, [notify, projectId, runStatus])

  const abandonRecovery = React.useCallback(async () => {
    if (!projectId || actionInFlight.current) return false
    actionInFlight.current = true
    setRunBusy(true)
    try {
      await generationRunAdapter.abandonRecovery({ projectId })
      notify("悬空结果已安全标记失败；系统会自动重新生成，不会覆盖已有正式图片", "warning")
      await runStatus.refresh()
      return true
    } catch (error) {
      notify(safeMessage(error, "放弃悬空结果失败"), "error")
      return false
    } finally {
      actionInFlight.current = false
      setRunBusy(false)
    }
  }, [notify, projectId, runStatus])

  const cancelTask = React.useCallback(async () => {
    if (!projectId || actionInFlight.current) return false
    actionInFlight.current = true
    setRunBusy(true)
    try {
      const cancelled = await generationRunAdapter.cancel({ projectId })
      if (cancelled.phase === "cancelled") {
        dispatch({ type: "QUEUE_DISCARDED", projectId })
        notify("当前队列已取消；图片和历史进度已保留，不会再被自动复用", "warning")
      } else {
        notify("取消请求已保存；系统正在回收在途任务，完成后会解除项目占用", "warning")
      }
      await runStatus.refresh()
      return true
    } catch (error) {
      notify(safeMessage(error, "取消当前队列失败"), "error")
      return false
    } finally {
      actionInFlight.current = false
      setRunBusy(false)
    }
  }, [dispatch, notify, projectId, runStatus])

  const cancelPendingRebuild = React.useCallback(async () => {
    if (!projectId || actionInFlight.current
      || runStatus.status?.phase !== "cancelling_rebuild"
      || runStatus.status?.canCancelPendingRebuild !== true) return false
    actionInFlight.current = true
    setRunBusy(true)
    try {
      await generationRunAdapter.cancelPendingRebuild({ projectId })
      notify("自动重建已取消；旧任务仍会继续安全收尾，完成后停在已取消状态", "warning")
      await runStatus.refresh()
      return true
    } catch (error) {
      notify(safeMessage(error, "取消自动重建失败"), "error")
      return false
    } finally {
      actionInFlight.current = false
      setRunBusy(false)
    }
  }, [notify, projectId, runStatus])

  return {
    abandonRecovery,
    cancelPendingRebuild,
    cancelTask,
    configurationBusy,
    continueTask,
    pauseTask,
    reclassifyAndBuildFinalQueue: () => startTask("reclassify-selected"),
    runBusy,
    saveAndStartTask: () => startTask("reuse-or-build"),
  }
}

export type GenerationActionsController = ReturnType<typeof useGenerationActions>
