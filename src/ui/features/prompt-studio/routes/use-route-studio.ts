import * as React from "react"

import { useRouteClassification } from "@/features/prompt-studio/routes/use-route-classification"
import { useRouteFormalRegistry } from "@/features/prompt-studio/routes/use-route-formal-registry"
import { useRoutePresetActions } from "@/features/prompt-studio/presets/use-route-preset-actions"
import { usePresetImportRequest } from "@/features/prompt-studio/presets/use-preset-import-request"
import { usePromptPresets } from "@/features/prompt-studio/presets/prompt-preset-context"
import type { RouteModule } from "@/features/prompt-studio/presets/prompt-preset-model"
import { promptCatalogAdapter } from "@/features/prompt-studio/prompt-studio-adapters"
import { clampPage, paginateAssets } from "@/services/list-model.mjs"
import {
  DEFAULT_ALLOWED_TARGET_FIELDS,
  DEFAULT_CONTROL_DIMENSIONS,
  applyModuleOperationsPreview,
  createRouteBranchFile,
  normalizeRouteModule,
  validateRouteModule,
} from "@/services/route-module-workbench.mjs"
import {
  readTemplateDraft,
  routeTargetFieldsFromTemplateDrafts,
} from "@/features/prompt-studio/templates/template-drafts.mjs"
import { normalizeTemplateFieldOrder } from "@/features/prompt-studio/fields/template-field-order.mjs"
import type { FileSelectionRequest, JsonRecord, Notify } from "@/lib/app-types"
import { safeMessage } from "@/lib/error-message"
import { downloadJson } from "@/lib/json-download"
import { clone, nowIso, uniqueId } from "@/lib/value-utils"
import { ROUTE_LIST_PAGE_SIZE } from "@/features/prompt-studio/routes/route-constants"
import { createLatestRequestGate } from "@/services/latest-request-gate.mjs"

type UseRouteStudioOptions = {
  active: boolean
  notify: Notify
  presetImportRequest?: FileSelectionRequest | null
  onPresetImportRequestHandled?: (requestId: number) => void
}

// Route Studio controller.
export function useRouteStudio({
  active,
  notify,
  presetImportRequest = null,
  onPresetImportRequestHandled,
}: UseRouteStudioOptions) {
  const { presets, setPresets, activePresetId, setActivePresetId, activePreset } = usePromptPresets()
  const [presetsOpen, setPresetsOpen] = React.useState(false)
  const [selectedModuleId, setSelectedModuleId] = React.useState<string | null>(null)
  const [module, setModule] = React.useState<RouteModule | null>(null)
  const [preview, setPreview] = React.useState<JsonRecord | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [deleteBranchOpen, setDeleteBranchOpen] = React.useState(false)
  const [routeFilter, setRouteFilter] = React.useState("")
  const [routePage, setRoutePage] = React.useState(0)
  const branchImportRef = React.useRef<HTMLInputElement>(null)
  const previewGate = React.useRef(createLatestRequestGate())
  const previewBusyToken = React.useRef<number | null>(null)
  const invalidateClassificationRef = React.useRef<() => void>(() => {})
  const invalidatePreview = React.useCallback(() => {
    previewGate.current.invalidate()
    if (previewBusyToken.current !== null) {
      previewBusyToken.current = null
      setBusy(false)
    }
  }, [])
  const presetActions = useRoutePresetActions({
    activePreset, activePresetId, notify, presets, setActivePresetId, setModule, setPresets,
    setSelectedModuleId,
  })
  const {
    applyImportedArtifacts, createPreset, deletePreset, deletePresetId, exportOpen, exportPreset,
    exportValue, importArtifacts, newPresetOpen, newPresetValue, pendingImport, presetImportRef,
    renameOpen, renamePreset, renameValue, setDeletePresetId, setExportOpen, setExportValue,
    setNewPresetOpen, setNewPresetValue, setPendingImport, setRenameOpen, setRenameValue,
  } = presetActions
  usePresetImportRequest({
    active, importArtifacts, onHandled: onPresetImportRequestHandled,
    request: presetImportRequest, setPresetsOpen,
  })

  const modules = activePreset?.modules ?? []
  const moduleIdentityKey = React.useMemo(
    () => modules.map((entry) => String(entry.id)).join("\u0000"),
    [modules],
  )
  const targetFieldsForModule = React.useCallback((entry: RouteModule) => (
    routeTargetFieldsFromTemplateDrafts(
      activePreset?.templates,
      entry?.scope,
      [...DEFAULT_ALLOWED_TARGET_FIELDS],
    )
  ), [activePreset?.templates])
  const targetFields = React.useMemo(
    () => module ? targetFieldsForModule(module) : [...DEFAULT_ALLOWED_TARGET_FIELDS],
    [module, targetFieldsForModule],
  )
  const {
    activeFormalConflict,
    catalogStatus,
    deleteBranch,
    resolveFormalConflict,
    saveFormal,
  } = useRouteFormalRegistry({
    active,
    activePreset,
    activePresetId,
    module,
    notify,
    presets,
    selectedModuleId,
    setBusy,
    setDeleteBranchOpen,
    setModule,
    setPresets,
    setSelectedModuleId,
    targetFields,
  })
  const filteredModules = React.useMemo(() => {
    const query = routeFilter.trim().toLocaleLowerCase("zh-CN")
    if (!query) return modules
    return modules.filter((entry) => `${entry.displayName} ${entry.id}`.toLocaleLowerCase("zh-CN").includes(query))
  }, [modules, routeFilter])
  const routePageCount = Math.max(1, Math.ceil(filteredModules.length / ROUTE_LIST_PAGE_SIZE))
  const visibleModules = React.useMemo(
    () => paginateAssets(filteredModules, routePage, ROUTE_LIST_PAGE_SIZE),
    [filteredModules, routePage],
  )

  const commitModule = React.useCallback((next: RouteModule) => {
    invalidateClassificationRef.current()
    const normalized = normalizeRouteModule(next)
    invalidatePreview()
    setModule(normalized)
    setPreview(null)
    setPresets((items) => items.map((preset) => preset.id === activePresetId
      ? { ...preset, revision: preset.revision + 1, updatedAt: nowIso(), modules: preset.modules.map((entry) => entry.id === selectedModuleId ? normalized : entry) }
      : preset))
  }, [activePresetId, invalidatePreview, selectedModuleId, setPresets])

  const classificationStudio = useRouteClassification({
    catalogStatus,
    commitModule,
    module,
    modules,
    notify,
    promptTemplates: activePreset?.templates,
    setBusy,
    targetFieldsForModule,
  })
  invalidateClassificationRef.current = classificationStudio.invalidateClassification
  const {
    formalModuleIds, setClassificationPreview, setClassificationReceipt, setClassificationRequest,
    testNotes,
  } = classificationStudio

  React.useEffect(() => () => previewGate.current.invalidate(), [])
  React.useEffect(() => { setRoutePage(0) }, [activePresetId, routeFilter])
  React.useEffect(() => {
    setRoutePage((page) => clampPage(page, filteredModules.length, ROUTE_LIST_PAGE_SIZE))
  }, [filteredModules.length])
  React.useEffect(() => {
    const selected = modules.find((item) => item.id === selectedModuleId) ?? modules[0] ?? null
    setSelectedModuleId(selected?.id ?? null)
    setModule(selected ? clone(selected) : null)
    setPreview(null)
    setClassificationRequest(null)
    setClassificationReceipt(null)
    setClassificationPreview(null)
  }, [activePresetId, moduleIdentityKey])

  const selectModule = (entry: RouteModule) => {
    invalidatePreview()
    setSelectedModuleId(entry.id)
    setModule(clone(entry))
    setPreview(null)
    setClassificationRequest(null)
    setClassificationReceipt(null)
    setClassificationPreview(null)
  }

  const newBranch = () => {
    invalidatePreview()
    const next = normalizeRouteModule({
      id: uniqueId("branch"), displayName: "新路由分支", family: "scene-environment", revision: 1,
      scope: { styles: ["cg"], assets: ["scene"], referenceModes: ["none", "style"] },
      classifier: { definition: "", selectionPolicy: "single-dominant", controlDimensions: [...DEFAULT_CONTROL_DIMENSIONS], tieBreak: "", noDefault: true },
      operations: [{ op: "append", field: "Scene/backdrop", value: "" }], tests: [], origin: { kind: "session-draft" },
    })
    setPresets((items) => items.map((preset) => preset.id === activePresetId ? { ...preset, revision: preset.revision + 1, updatedAt: nowIso(), modules: [...preset.modules, next] } : preset))
    setSelectedModuleId(next.id)
    setModule(next)
  }

  const duplicateBranch = () => {
    if (!module) return
    invalidatePreview()
    const next = normalizeRouteModule({ ...clone(module), id: uniqueId(`${module.id}-copy`), displayName: `${module.displayName} 副本`, revision: 1, origin: { kind: "session-draft" } })
    setPresets((items) => items.map((preset) => preset.id === activePresetId ? { ...preset, revision: preset.revision + 1, modules: [...preset.modules, next], updatedAt: nowIso() } : preset))
    setSelectedModuleId(next.id)
    setModule(next)
  }

  const resolvePreview = async () => {
    if (!module) return
    const token = previewGate.current.begin()
    previewBusyToken.current = token
    const requestedModule = clone(module)
    const requestedNotes = testNotes.trim()
    setBusy(true)
    try {
      const base = await promptCatalogAdapter.resolve({
        style: requestedModule.scope.styles[0] || "cg",
        asset: requestedModule.scope.assets[0] || "scene",
        referenceMode: requestedModule.scope.referenceModes[0] || "none",
        referenceCount: requestedModule.scope.referenceModes[0] === "visual-consistency" ? 2 : requestedModule.scope.referenceModes[0] === "none" ? 0 : 1,
        ...(requestedNotes ? { productionNotes: requestedNotes } : {}),
      })
      if (previewGate.current.isCurrent(token)) {
        const style = requestedModule.scope.styles[0] || "cg"
        const asset = requestedModule.scope.assets[0] || "scene"
        const referenceMode = requestedModule.scope.referenceModes[0] || "none"
        const draft = readTemplateDraft(activePreset?.templates, style, asset, referenceMode)
        const promptFields = draft
          ? normalizeTemplateFieldOrder(base.promptFields, draft.promptFields)
          : base.promptFields
        setPreview({ base: { ...base, promptFields }, applied: applyModuleOperationsPreview(promptFields, requestedModule) })
      }
    } catch (error) {
      if (previewGate.current.isCurrent(token)) notify(safeMessage(error, "提示词预览生成失败"), "error")
    }
    finally {
      if (previewBusyToken.current === token) {
        previewBusyToken.current = null
        setBusy(false)
      }
    }
  }

  const exportCurrentBranch = async () => {
    if (!module) return
    try {
      const result = await downloadJson(
        `${module.displayName}.ka-route-branch.json`,
        createRouteBranchFile({ module, source: { app: "KA Prompt Studio" } }),
      )
      if (result.saved) notify(`当前分支已导出：${result.fileName}`)
      else notify("已取消导出", "warning")
    } catch (error) {
      notify(safeMessage(error, "当前分支导出失败"), "error")
    }
  }

  const dialogStudio = {
    applyImportedArtifacts, catalogStatus, createPreset, deleteBranch, deleteBranchOpen, deletePreset,
    deletePresetId, exportOpen, exportPreset, exportValue, module, newPresetOpen, newPresetValue,
    pendingImport, renameOpen, renamePreset, renameValue, setDeleteBranchOpen, setDeletePresetId,
    setExportOpen, setExportValue, setNewPresetOpen, setNewPresetValue, setPendingImport,
    setRenameOpen, setRenameValue,
  }
  const presetsPanelStudio = {
    activePreset, activePresetId, importArtifacts, presetImportRef, presets, presetsOpen,
    setActivePresetId, setDeletePresetId, setExportOpen, setExportValue, setNewPresetOpen,
    setNewPresetValue, setPresetsOpen, setRenameOpen, setRenameValue,
  }
  const moduleListStudio = {
    branchImportRef, filteredModules, formalModuleIds, importArtifacts, modules, newBranch,
    routeFilter, routePage, routePageCount, selectModule, selectedModuleId, setRouteFilter,
    setRoutePage, visibleModules,
  }

  return {
    activeFormalConflict, busy, catalogStatus, classificationStudio, commitModule, dialogStudio, duplicateBranch,
    exportCurrentBranch, module, moduleListStudio, presetsPanelStudio, preview, resolvePreview,
    resolveFormalConflict, saveFormal, setDeleteBranchOpen, targetFields,
  }
}

export type RouteStudioController = ReturnType<typeof useRouteStudio>
