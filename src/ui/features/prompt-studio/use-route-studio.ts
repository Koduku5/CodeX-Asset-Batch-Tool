import * as React from "react"

import { useRouteClassification } from "@/features/prompt-studio/use-route-classification"
import { useRoutePresetActions } from "@/features/prompt-studio/use-route-preset-actions"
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
  makeTemplateBinding,
  readTemplateDraft,
  routeTargetFieldsFromTemplateDrafts,
} from "@/features/prompt-studio/template-drafts.mjs"
import { normalizeTemplateFieldOrder } from "@/features/prompt-studio/template-field-order.mjs"
import {
  JsonRecord,
  RouteModule,
  ToastState,
} from "@/features/workbench/workbench-types"
import {
  ROUTE_LIST_PAGE_SIZE,
} from "@/features/workbench/workbench-constants"
import {
  catalogAdapter,
  routeAdminAdapter,
} from "@/features/workbench/workbench-adapters"
import {
  clone,
  downloadJson,
  nowIso,
  safeMessage,
  uniqueId,
} from "@/features/workbench/workbench-utils"
import {
  readStoredPresets,
  routeModulesFromCatalogSummary,
  usePromptPresets,
  withoutRetiredCatalogEnhancers,
} from "@/features/prompt-studio/prompt-preset-store"
import {
  acceptFormalConflict,
  createFormalModuleBaseline,
  reconcileFormalModuleDraft,
} from "@/services/formal-module-draft.mjs"
import { createLatestRequestGate } from "@/services/latest-request-gate.mjs"

type UseRouteStudioOptions = {
  notify: (message: string, tone?: ToastState["tone"]) => void
}

const formalDraftKey = (presetId: string, moduleId: string) => `${presetId}:${moduleId}`

// Route Studio controller.
export function useRouteStudio({ notify }: UseRouteStudioOptions) {
  const { presets, setPresets, activePresetId, setActivePresetId, activePreset } = usePromptPresets()
  const [catalogStatus, setCatalogStatus] = React.useState<JsonRecord | null>(null)
  const [presetsOpen, setPresetsOpen] = React.useState(false)
  const [selectedModuleId, setSelectedModuleId] = React.useState<string | null>(null)
  const [module, setModule] = React.useState<RouteModule | null>(null)
  const [preview, setPreview] = React.useState<JsonRecord | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [deleteBranchOpen, setDeleteBranchOpen] = React.useState(false)
  const [routeFilter, setRouteFilter] = React.useState("")
  const [routePage, setRoutePage] = React.useState(0)
  const branchImportRef = React.useRef<HTMLInputElement>(null)
  const catalogRefreshGate = React.useRef(createLatestRequestGate())
  const previewGate = React.useRef(createLatestRequestGate())
  const previewBusyToken = React.useRef<number | null>(null)
  const invalidateClassificationRef = React.useRef<() => void>(() => {})
  const formalMutationInFlight = React.useRef(false)
  const formalBaselines = React.useRef(new Map<string, any>())
  const [formalConflicts, setFormalConflicts] = React.useState<Record<string, any>>({})
  const formalConflictsRef = React.useRef(formalConflicts)
  const presetsRef = React.useRef(presets)
  const activePresetIdRef = React.useRef(activePresetId)
  const selectedModuleIdRef = React.useRef(selectedModuleId)
  presetsRef.current = presets
  activePresetIdRef.current = activePresetId
  selectedModuleIdRef.current = selectedModuleId
  formalConflictsRef.current = formalConflicts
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

  const modules = activePreset?.modules ?? []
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
  const activeFormalConflict = selectedModuleId
    ? formalConflicts[formalDraftKey(activePresetId, selectedModuleId)] ?? null
    : null
  const scopeFilteredModules = React.useMemo(() => {
    if (!module) return modules
    return modules.filter((entry) =>
      entry.scope.assets.some((value: string) => module.scope.assets.includes(value))
      && entry.scope.styles.some((value: string) => module.scope.styles.includes(value))
      && entry.scope.referenceModes.some((value: string) => module.scope.referenceModes.includes(value)))
  }, [module, modules])
  const filteredModules = React.useMemo(() => {
    const query = routeFilter.trim().toLocaleLowerCase("zh-CN")
    if (!query) return scopeFilteredModules
    return scopeFilteredModules.filter((entry) => `${entry.displayName} ${entry.id}`.toLocaleLowerCase("zh-CN").includes(query))
  }, [routeFilter, scopeFilteredModules])
  const routePageCount = Math.max(1, Math.ceil(filteredModules.length / ROUTE_LIST_PAGE_SIZE))
  const visibleModules = React.useMemo(
    () => paginateAssets(filteredModules, routePage, ROUTE_LIST_PAGE_SIZE),
    [filteredModules, routePage],
  )

  const refreshCatalog = React.useCallback(async () => {
    const token = catalogRefreshGate.current.begin()
    try {
      const status = await catalogAdapter.getStatus()
      if (!catalogRefreshGate.current.isCurrent(token)) return null
      const registered = routeModulesFromCatalogSummary(status.catalogSummary)
      const registeredById = new Map(registered.map((entry) => [String(entry.id), entry]))
      const nextBaselines = new Map(formalBaselines.current)
      const nextConflicts: Record<string, any> = {}
      const sourcePresets = presetsRef.current.length ? presetsRef.current : readStoredPresets(registered)
      const nextPresets = sourcePresets.map((preset) => {
        const retained = withoutRetiredCatalogEnhancers(preset.modules)
        const currentIds = new Set(retained.map((entry) => String(entry.id)))
        const candidates = preset.id === "workspace"
          ? [...retained, ...registered.filter((entry) => !currentIds.has(String(entry.id)))]
          : retained
        const nextModules = candidates.map((entry) => {
          const key = formalDraftKey(preset.id, String(entry.id))
          const registeredModule = registeredById.get(String(entry.id)) ?? null
          const baseline = nextBaselines.get(key) ?? null
          if (!registeredModule && !baseline) return entry
          const reconciled = reconcileFormalModuleDraft({
            draft: entry,
            registered: registeredModule,
            baseline,
            catalogFingerprint: status.catalogFingerprint,
          })
          if (reconciled.baseline) nextBaselines.set(key, reconciled.baseline)
          else nextBaselines.delete(key)
          if (reconciled.conflict) nextConflicts[key] = reconciled.conflict
          else if (formalConflictsRef.current[key]) {
            nextConflicts[key] = {
              ...formalConflictsRef.current[key],
              registered: registeredModule,
              catalogFingerprint: status.catalogFingerprint,
            }
          }
          return reconciled.draft
        })
        return { ...preset, modules: nextModules }
      })
      formalBaselines.current = nextBaselines
      formalConflictsRef.current = nextConflicts
      presetsRef.current = nextPresets
      setFormalConflicts(nextConflicts)
      setCatalogStatus(status)
      setPresets(nextPresets)
      const active = nextPresets.find((preset) => preset.id === activePresetIdRef.current)
      const selected = active?.modules.find((entry) => entry.id === selectedModuleIdRef.current) ?? null
      if (selected) setModule(clone(selected))
      return status
    } catch (error) {
      if (catalogRefreshGate.current.isCurrent(token)) notify(safeMessage(error, "正式提示词注册表读取失败"), "error")
      return null
    }
  }, [notify, setPresets])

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

  React.useEffect(() => {
    void refreshCatalog()
    return () => {
      catalogRefreshGate.current.invalidate()
      previewGate.current.invalidate()
    }
  }, [refreshCatalog])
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
  }, [activePresetId, modules.length])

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

  const resolveFormalConflict = (keepLocalDraft: boolean) => {
    if (!module || !activeFormalConflict) return
    const key = formalDraftKey(activePresetId, String(module.id))
    const accepted = acceptFormalConflict({
      conflict: activeFormalConflict,
      keepLocalDraft,
      localDraft: module,
    })
    if (accepted.baseline) formalBaselines.current.set(key, accepted.baseline)
    else formalBaselines.current.delete(key)
    const nextConflicts = { ...formalConflictsRef.current }
    delete nextConflicts[key]
    formalConflictsRef.current = nextConflicts
    setFormalConflicts(nextConflicts)
    if (accepted.draft) {
      setModule(accepted.draft)
      setPresets((items) => items.map((preset) => preset.id === activePresetId ? {
        ...preset,
        revision: preset.revision + 1,
        updatedAt: nowIso(),
        modules: preset.modules.map((entry) => entry.id === module.id ? accepted.draft : entry),
      } : preset))
      notify(keepLocalDraft ? "已保留本地草稿并基于当前正式版本重新确认" : "已载入当前正式版本")
    } else {
      setPresets((items) => items.map((preset) => preset.id === activePresetId ? {
        ...preset,
        revision: preset.revision + 1,
        updatedAt: nowIso(),
        modules: preset.modules.filter((entry) => entry.id !== module.id),
      } : preset))
      setSelectedModuleId(null)
      setModule(null)
      notify("正式分支已被删除，本地旧草稿已移出当前预设", "warning")
    }
  }

  const deleteBranch = async () => {
    if (!module || formalMutationInFlight.current) return
    if (activeFormalConflict) {
      notify("正式分支已在其他位置变化，请先处理版本冲突", "warning")
      return
    }
    formalMutationInFlight.current = true
    setBusy(true)
    try {
      const formal = (catalogStatus?.catalogSummary?.conditionModules ?? []).some((entry: RouteModule) => entry.id === module.id)
      if (formal && catalogStatus) {
        const key = formalDraftKey(activePresetId, String(module.id))
        const baseline = formalBaselines.current.get(key)
        if (!baseline) throw new Error("尚未取得该正式分支的草稿基线，请刷新后重试")
        await routeAdminAdapter.remove(module.id, { expectedCatalogFingerprint: baseline.catalogFingerprint })
        formalBaselines.current.delete(key)
        await refreshCatalog()
      }
      setPresets((items) => items.map((preset) => preset.id === activePresetId ? { ...preset, revision: preset.revision + 1, modules: preset.modules.filter((entry) => entry.id !== module.id), updatedAt: nowIso() } : preset))
      setSelectedModuleId(null)
      setModule(null)
      notify(formal ? "正式分支已从注册表删除" : "当前预设中的分支已删除")
    } catch (error) {
      if ((error as any)?.code === "CATALOG_CONFLICT") await refreshCatalog()
      notify(safeMessage(error, "分支删除失败"), "error")
    }
    finally {
      formalMutationInFlight.current = false
      setBusy(false)
      setDeleteBranchOpen(false)
    }
  }

  const saveFormal = async () => {
    if (!module || !catalogStatus || formalMutationInFlight.current) return
    if (activeFormalConflict) {
      notify("正式分支已在其他位置变化，请先选择载入正式版本或保留本地草稿", "warning")
      return
    }
    const customTargetFields: string[] = [...new Set<string>(module.operations
      .filter((operation: JsonRecord) => operation.op !== "replaceWith")
      .map((operation: JsonRecord) => String(operation.field || "").trim())
      .filter((field: string) => field && !DEFAULT_ALLOWED_TARGET_FIELDS.includes(field)))]
    const { customTargetFields: _staleCustomTargetFields, ...origin } = module.origin ?? { kind: "prompt-studio" }
    let templateBinding
    try {
      templateBinding = customTargetFields.length ? await makeTemplateBinding({
          presetId: activePresetId,
          templates: activePreset?.templates,
          scope: module.scope,
          builtinTargetFields: [...DEFAULT_ALLOWED_TARGET_FIELDS],
          customTargetFields,
        }) : undefined
    } catch (error) {
      notify(safeMessage(error, "自定义字段没有覆盖当前路由范围"), "error")
      return
    }
    const formalCandidate = {
      ...module,
      origin,
      templateBinding,
    }
    const validation = validateRouteModule(formalCandidate, { allowedTargetFields: targetFields })
    if (!validation.valid) {
      notify(validation.errors[0]?.message || "请先补全分支条件和提示词修改", "error")
      return
    }
    formalMutationInFlight.current = true
    setBusy(true)
    try {
      const key = formalDraftKey(activePresetId, String(module.id))
      const formal = (catalogStatus.catalogSummary?.conditionModules ?? []).some((entry: RouteModule) => entry.id === module.id)
      const baseline = formalBaselines.current.get(key)
      if (formal && !baseline) throw new Error("尚未取得该正式分支的草稿基线，请刷新后重试")
      const receipt = await routeAdminAdapter.save(validation.module, {
        allowedTargetFields: targetFields,
        expectedCatalogFingerprint: baseline?.catalogFingerprint ?? catalogStatus.catalogFingerprint,
      })
      const savedModule = normalizeRouteModule(receipt.module)
      formalBaselines.current.set(key, createFormalModuleBaseline(savedModule, receipt.catalogFingerprint))
      setModule(savedModule)
      const nextPresets = presetsRef.current.map((preset) => preset.id === activePresetId ? {
        ...preset,
        revision: preset.revision + 1,
        updatedAt: nowIso(),
        modules: preset.modules.map((entry) => entry.id === module.id ? savedModule : entry),
      } : preset)
      presetsRef.current = nextPresets
      setPresets(nextPresets)
      await refreshCatalog()
      notify("分支已写入正式提示词注册表")
    } catch (error) {
      if ((error as any)?.code === "CATALOG_CONFLICT") await refreshCatalog()
      notify(safeMessage(error, "正式分支保存失败"), "error")
    }
    finally {
      formalMutationInFlight.current = false
      setBusy(false)
    }
  }

  const resolvePreview = async () => {
    if (!module) return
    const token = previewGate.current.begin()
    previewBusyToken.current = token
    const requestedModule = clone(module)
    const requestedNotes = testNotes.trim()
    setBusy(true)
    try {
      const base = await catalogAdapter.resolve({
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

  const validateBranch = () => {
    if (!module) return
    const result = validateRouteModule(module, { allowedTargetFields: targetFields })
    notify(result.valid ? "分支结构校验通过" : result.errors[0]?.message || "校验失败", result.valid ? "good" : "error")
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
    resolveFormalConflict, saveFormal, setDeleteBranchOpen, targetFields, validateBranch,
  }
}

export type RouteStudioController = ReturnType<typeof useRouteStudio>
