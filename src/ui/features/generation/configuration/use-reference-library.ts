import * as React from "react"

import { STYLES } from "@/lib/asset-catalog"
import type { JsonRecord, Notify } from "@/lib/app-types"
import { safeMessage } from "@/lib/error-message"
import { generationBatchAdapter } from "@/features/generation/generation-adapters"
import type { GenerationConfigurationController } from "@/features/generation/configuration/use-generation-configuration"

type Options = {
  configuration: GenerationConfigurationController
  notify: Notify
  projectId: string | null
}

export function useReferenceLibrary({ configuration, notify, projectId }: Options) {
  const { dispatch, state, stateRef } = configuration
  const [references, setReferences] = React.useState<JsonRecord[]>([])
  const [busy, setBusy] = React.useState(false)
  const [readyProjectId, setReadyProjectId] = React.useState<string | null>(null)
  const [unavailable, setUnavailable] = React.useState(false)
  const uploadRef = React.useRef<HTMLInputElement>(null)
  const uploadInFlightRef = React.useRef(false)
  const reloadInFlightRef = React.useRef<{ projectId: string; promise: Promise<boolean> } | null>(null)
  const projectRef = React.useRef(projectId)
  projectRef.current = projectId

  const reload = React.useCallback(async () => {
    if (!projectId) {
      setReferences([])
      setReadyProjectId(null)
      setUnavailable(false)
      return true
    }
    if (reloadInFlightRef.current?.projectId === projectId) return reloadInFlightRef.current.promise
    const requestedProjectId = projectId
    if (projectRef.current === requestedProjectId) setUnavailable(false)
    const promise = generationBatchAdapter.listReferences({ projectId: requestedProjectId })
      .then((entries) => {
        if (projectRef.current === requestedProjectId) {
          setReferences(entries)
          setReadyProjectId(requestedProjectId)
          setUnavailable(false)
        }
        return true
      })
      .catch((error) => {
        if (projectRef.current === requestedProjectId) {
          setReadyProjectId(null)
          setUnavailable(true)
          notify(safeMessage(error, "参考图读取失败"), "error")
        }
        return false
      })
      .finally(() => {
        if (reloadInFlightRef.current?.promise === promise) reloadInFlightRef.current = null
      })
    reloadInFlightRef.current = { projectId: requestedProjectId, promise }
    return promise
  }, [notify, projectId])

  React.useEffect(() => {
    setReferences([])
    setReadyProjectId(null)
    setUnavailable(false)
    if (!projectId) return
    void reload()
  }, [reload])

  const selectedReferenceIds = React.useMemo(
    () => state.selectedReferenceIdsBySheet[state.activeSheet] ?? [],
    [state.activeSheet, state.selectedReferenceIdsBySheet],
  )
  const selectedReferenceSet = React.useMemo(() => new Set(selectedReferenceIds), [selectedReferenceIds])
  const visibleReferences = React.useMemo(
    () => references.filter((entry) => entry.styleId === state.style && entry.sheetName === state.activeSheet),
    [references, state.activeSheet, state.style],
  )
  const activePreviewReference = React.useMemo(
    () => visibleReferences.find((entry) => entry.referenceId === state.previewReferenceId)
      ?? visibleReferences.find((entry) => selectedReferenceSet.has(entry.referenceId))
      ?? visibleReferences[0]
      ?? null,
    [selectedReferenceSet, state.previewReferenceId, visibleReferences],
  )

  const changeReferenceMode = React.useCallback((value: string) => {
    const current = stateRef.current
    dispatch({
      type: "EDIT",
      patch: {
        referenceModeBySheet: { ...current.referenceModeBySheet, [current.activeSheet]: value },
        ...(value === "none" ? {
          selectedReferenceIdsBySheet: { ...current.selectedReferenceIdsBySheet, [current.activeSheet]: [] },
        } : {}),
      },
    })
  }, [dispatch, stateRef])

  const toggleReferenceSelection = React.useCallback((referenceId: string, checked: boolean) => {
    const current = stateRef.current
    const currentIds = current.selectedReferenceIdsBySheet[current.activeSheet] ?? []
    const nextIds = checked
      ? [...new Set([...currentIds, referenceId])]
      : currentIds.filter((id) => id !== referenceId)
    const nextMode = checked && current.referenceModeBySheet[current.activeSheet] === "none"
      ? "style"
      : !nextIds.length ? "none" : current.referenceModeBySheet[current.activeSheet]
    dispatch({
      type: "EDIT",
      patch: {
        previewReferenceId: checked ? referenceId : current.previewReferenceId,
        referenceModeBySheet: { ...current.referenceModeBySheet, [current.activeSheet]: nextMode },
        selectedReferenceIdsBySheet: { ...current.selectedReferenceIdsBySheet, [current.activeSheet]: nextIds },
      },
    })
  }, [dispatch, stateRef])

  const uploadReferences = React.useCallback(async (files: FileList | File[]) => {
    const pendingFiles = Array.from(files)
    const contextState = stateRef.current
    if (!projectId || contextState.projectId !== projectId || !pendingFiles.length) return
    if (uploadInFlightRef.current) {
      notify("上一批参考图仍在上传，请稍候", "warning")
      return
    }
    uploadInFlightRef.current = true
    const context = { projectId, style: contextState.style, activeSheet: contextState.activeSheet }
    const uploaded: JsonRecord[] = []
    const failed: { file: File; error: unknown }[] = []
    setBusy(true)
    try {
      for (const file of pendingFiles) {
        try {
          uploaded.push(await generationBatchAdapter.uploadReference({
            projectId: context.projectId,
            styleId: context.style,
            sheetName: context.activeSheet,
            file,
          }))
        } catch (error) {
          failed.push({ file, error })
        }
      }
      if (projectRef.current !== context.projectId) return
      await reload()
      const latest = stateRef.current
      if (uploaded.length && latest.style === context.style) {
        const uploadedIds = uploaded.map((entry) => entry.referenceId)
        const prior = latest.selectedReferenceIdsBySheet[context.activeSheet] ?? []
        dispatch({
          type: "EDIT",
          patch: {
            previewReferenceId: latest.activeSheet === context.activeSheet ? uploaded.at(-1)!.referenceId : latest.previewReferenceId,
            referenceModeBySheet: {
              ...latest.referenceModeBySheet,
              [context.activeSheet]: latest.referenceModeBySheet[context.activeSheet] === "none"
                ? "style"
                : latest.referenceModeBySheet[context.activeSheet],
            },
            selectedReferenceIdsBySheet: {
              ...latest.selectedReferenceIdsBySheet,
              [context.activeSheet]: [...new Set([...prior, ...uploadedIds])],
            },
          },
        })
      }
      if (failed.length) {
        const details = failed.slice(0, 3).map(({ file, error }) => `${file.name}（${safeMessage(error, "上传失败")}）`).join("、")
        notify(`参考图成功 ${uploaded.length} 张，失败 ${failed.length} 张：${details}${failed.length > 3 ? `等 ${failed.length} 张` : ""}`, uploaded.length ? "warning" : "error")
      } else {
        notify(`${pendingFiles.length} 张参考图已添加到${context.activeSheet}`)
      }
    } finally {
      uploadInFlightRef.current = false
      setBusy(false)
      if (uploadRef.current) uploadRef.current.value = ""
    }
  }, [dispatch, notify, projectId, reload, stateRef])

  const removeReference = React.useCallback(async (referenceId: string) => {
    if (!projectId || stateRef.current.projectId !== projectId) return
    setBusy(true)
    try {
      await generationBatchAdapter.removeReference({ projectId, referenceId })
      if (projectRef.current !== projectId) return
      const current = stateRef.current
      const removedSheet = references.find((entry) => entry.referenceId === referenceId)?.sheetName
      const nextSelections = Object.fromEntries(Object.entries(current.selectedReferenceIdsBySheet)
        .map(([sheet, ids]) => [sheet, ids.filter((id) => id !== referenceId)]))
      const removedWasSelected = Boolean(removedSheet)
        && (current.selectedReferenceIdsBySheet[removedSheet] ?? []).includes(referenceId)
      dispatch({
        type: removedWasSelected ? "EDIT" : "SET_PREVIEW_REFERENCE",
        ...(removedWasSelected ? {
          patch: {
            selectedReferenceIdsBySheet: nextSelections,
            referenceModeBySheet: nextSelections[removedSheet].length
              ? current.referenceModeBySheet
              : { ...current.referenceModeBySheet, [removedSheet]: "none" },
            previewReferenceId: current.previewReferenceId === referenceId ? null : current.previewReferenceId,
          },
        } : { value: current.previewReferenceId === referenceId ? null : current.previewReferenceId }),
      })
      await reload()
      notify("参考图已删除")
    } catch (error) {
      notify(safeMessage(error, "参考图删除失败"), "error")
    } finally {
      setBusy(false)
    }
  }, [dispatch, notify, projectId, references, reload, stateRef])

  return {
    activePreviewReference,
    busy: busy || Boolean(projectId && readyProjectId !== projectId),
    references,
    retry: reload,
    removeReference,
    selectedReferenceIds,
    styleLabel: STYLES.find((entry) => entry.id === state.style)?.label ?? state.style,
    toggleReferenceSelection,
    uploadRef,
    uploadReferences,
    unavailable,
    visibleReferences,
    changeReferenceMode,
  }
}

export type ReferenceLibraryController = ReturnType<typeof useReferenceLibrary>
