import * as React from "react"

import { SHEETS } from "@/lib/asset-catalog"
import type { JsonRecord, Notify } from "@/lib/app-types"
import { safeMessage } from "@/lib/error-message"
import { createLatestRequestGate } from "@/services/latest-request-gate.mjs"
import { generationBatchAdapter } from "@/features/generation/generation-adapters"
import type { GenerationPromptSource } from "@/features/generation/generation-contracts"
import {
  blankCustomReferenceFields,
  blankReferenceModes,
  blankReferenceSelections,
  readLegacyBatchCustomFields,
  writeBatchCustomFields,
} from "@/features/generation/configuration/batch-custom-fields"
import {
  generationDraftReducer,
  initialGenerationDraftState,
} from "@/features/generation/configuration/generation-draft-reducer.mjs"

export type GenerationDraftState = {
  activeSheet: string
  backend: string
  builtinConcurrency: string
  customFieldsBySheet: JsonRecord
  draftRevision: number
  enabledSheets: string[]
  generationLimit: string
  preparedRevision: number | null
  previewReferenceId: string | null
  projectId: string | null
  promptRevisionKey: string
  referenceModeBySheet: Record<string, string>
  savedRevision: number | null
  selectedReferenceIdsBySheet: Record<string, string[]>
  style: string
  userEditRevision: number
}

type Options = {
  notify: Notify
  projectId: string | null
  promptSource: GenerationPromptSource
}

export function useGenerationConfiguration({ notify, projectId, promptSource }: Options) {
  const [state, dispatch] = React.useReducer(
    generationDraftReducer as any,
    { projectId, promptRevisionKey: promptSource.revisionKey, sheets: [...SHEETS] },
    initialGenerationDraftState as any,
  ) as [GenerationDraftState, React.Dispatch<any>]
  const stateRef = React.useRef(state)
  stateRef.current = state
  const savedBatchGate = React.useRef(createLatestRequestGate())
  const customFieldsLoadGeneration = React.useRef(0)
  const customFieldsEditGeneration = React.useRef(0)
  const [customFieldsReadyKey, setCustomFieldsReadyKey] = React.useState<string | null>(null)
  const [customFieldsUnavailableKey, setCustomFieldsUnavailableKey] = React.useState<string | null>(null)
  const [customFieldsLoadAttempt, setCustomFieldsLoadAttempt] = React.useState(0)
  const [savedBatchReadyProject, setSavedBatchReadyProject] = React.useState<string | null>(null)
  const [savedBatchUnavailable, setSavedBatchUnavailable] = React.useState(false)
  const [savedBatchLoadAttempt, setSavedBatchLoadAttempt] = React.useState(0)
  const [busy, setBusy] = React.useState(false)

  React.useEffect(() => {
    savedBatchGate.current.invalidate()
    customFieldsLoadGeneration.current += 1
    setCustomFieldsReadyKey(null)
    setCustomFieldsUnavailableKey(null)
    setSavedBatchReadyProject(null)
    setSavedBatchUnavailable(false)
    setBusy(false)
    dispatch({
      type: "RESET_PROJECT",
      projectId,
      promptRevisionKey: promptSource.revisionKey,
      sheets: [...SHEETS],
    })
  }, [projectId]) // Prompt revisions are handled independently below.

  React.useEffect(() => {
    dispatch({ type: "PROMPT_REVISION_CHANGED", value: promptSource.revisionKey })
  }, [promptSource.revisionKey])

  React.useEffect(() => {
    if (!projectId || state.projectId !== projectId) return
    const token = savedBatchGate.current.begin()
    const expectedUserEditRevision = stateRef.current.userEditRevision
    setSavedBatchUnavailable(false)
    setBusy(true)
    void generationBatchAdapter.getBuiltinBatch({ projectId }).then((saved: JsonRecord | null) => {
      if (!savedBatchGate.current.isCurrent(token)) return
      if (saved) {
        const restoredSelections = { ...blankReferenceSelections(), ...(saved.selectedReferenceIdsBySheet ?? {}) }
        dispatch({
          type: "HYDRATE_SAVED",
          projectId,
          expectedUserEditRevision,
          snapshot: {
            builtinConcurrency: String(saved.builtinConcurrency ?? 3),
            enabledSheets: saved.enabledSheets,
            generationLimit: String(saved.generationLimit),
            referenceModeBySheet: Object.fromEntries(SHEETS.map((sheet) => [
              sheet,
              restoredSelections[sheet]?.length
                ? String(saved.referenceModeBySheet[sheet] ?? "style").replaceAll("_", "-")
                : "none",
            ])),
            selectedReferenceIdsBySheet: restoredSelections,
            style: saved.styleId,
          },
        })
      }
      setSavedBatchReadyProject(projectId)
    }).catch((error: unknown) => {
      if (savedBatchGate.current.isCurrent(token)) {
        setSavedBatchReadyProject(null)
        setSavedBatchUnavailable(true)
        notify(safeMessage(error, "已保存的批次配置读取失败"), "error")
      }
    }).finally(() => {
      if (savedBatchGate.current.isCurrent(token)) {
        setBusy(false)
      }
    })
    return () => savedBatchGate.current.invalidate(token)
  }, [notify, projectId, savedBatchLoadAttempt, state.projectId])

  React.useEffect(() => {
    const generation = ++customFieldsLoadGeneration.current
    const key = projectId ? `${projectId}|${state.style}` : null
    setCustomFieldsReadyKey(null)
    setCustomFieldsUnavailableKey(null)
    if (!projectId || !key) {
      dispatch({ type: "HYDRATE_CUSTOM_FIELDS", projectId, style: state.style, value: blankCustomReferenceFields() })
      return
    }
    if (savedBatchReadyProject !== projectId) return
    const expectedEditGeneration = customFieldsEditGeneration.current
    const legacy = readLegacyBatchCustomFields(projectId, state.style)
    let active = true
    void generationBatchAdapter.getBuiltinBatchDraft({ projectId, styleId: state.style }).then((draft: JsonRecord | null) => {
      if (!active || customFieldsLoadGeneration.current !== generation) return
      if (customFieldsEditGeneration.current !== expectedEditGeneration) {
        setCustomFieldsReadyKey(key)
        return
      }
      dispatch({
        type: "HYDRATE_CUSTOM_FIELDS",
        projectId,
        style: state.style,
        value: draft?.customFieldsBySheet ?? legacy.fields,
      })
      setCustomFieldsReadyKey(key)
    }).catch((error: unknown) => {
      if (!active || customFieldsLoadGeneration.current !== generation) return
      if (customFieldsEditGeneration.current !== expectedEditGeneration) {
        setCustomFieldsReadyKey(key)
        return
      }
      if (legacy.found) {
        dispatch({ type: "HYDRATE_CUSTOM_FIELDS", projectId, style: state.style, value: legacy.fields })
        setCustomFieldsReadyKey(key)
        notify(safeMessage(error, "项目批次草稿读取失败，已暂用旧版本地草稿"), "warning")
      } else {
        setCustomFieldsUnavailableKey(key)
        notify(safeMessage(error, "项目批次草稿读取失败"), "error")
      }
    })
    return () => { active = false }
  }, [customFieldsLoadAttempt, notify, projectId, savedBatchReadyProject, state.style])

  React.useEffect(() => {
    const key = projectId ? `${projectId}|${state.style}` : null
    if (!projectId || !key || customFieldsReadyKey !== key) return
    writeBatchCustomFields(projectId, state.style, state.customFieldsBySheet)
    const timer = window.setTimeout(() => {
      void generationBatchAdapter.saveBuiltinBatchDraft({
        projectId,
        styleId: state.style,
        customFieldsBySheet: state.customFieldsBySheet,
      }).catch((error: unknown) => notify(safeMessage(error, "项目批次草稿保存失败"), "warning"))
    }, 350)
    return () => window.clearTimeout(timer)
  }, [customFieldsReadyKey, notify, projectId, state.customFieldsBySheet, state.style])

  const edit = React.useCallback((patch: Partial<GenerationDraftState>) => {
    if (Object.hasOwn(patch, "customFieldsBySheet") || Object.hasOwn(patch, "style")) {
      customFieldsEditGeneration.current += 1
    }
    dispatch({ type: "EDIT", patch })
  }, [])

  const changeStyle = React.useCallback((value: string) => edit({
    style: value,
    selectedReferenceIdsBySheet: blankReferenceSelections(),
    referenceModeBySheet: blankReferenceModes(),
    customFieldsBySheet: blankCustomReferenceFields(),
    previewReferenceId: null,
  }), [edit])

  const retryLoad = React.useCallback(() => {
    if (savedBatchUnavailable) setSavedBatchLoadAttempt((value) => value + 1)
    else if (customFieldsUnavailableKey) setCustomFieldsLoadAttempt((value) => value + 1)
  }, [customFieldsUnavailableKey, savedBatchUnavailable])

  const currentCustomFieldsKey = projectId ? `${projectId}|${state.style}` : null
  const unavailable = savedBatchUnavailable || Boolean(
    currentCustomFieldsKey && customFieldsUnavailableKey === currentCustomFieldsKey,
  )

  return {
    busy: busy || Boolean(projectId && (
      savedBatchReadyProject !== projectId
      || customFieldsReadyKey !== `${projectId}|${state.style}`
    )),
    changeStyle,
    dispatch,
    edit,
    retryLoad,
    setActiveSheet: (value: string) => dispatch({ type: "SET_ACTIVE_SHEET", value }),
    setBackend: (value: string) => dispatch({ type: "SET_BACKEND", value }),
    setPreviewReferenceId: (value: string | null) => dispatch({ type: "SET_PREVIEW_REFERENCE", value }),
    state,
    stateRef,
    unavailable,
  }
}

export type GenerationConfigurationController = ReturnType<typeof useGenerationConfiguration>
