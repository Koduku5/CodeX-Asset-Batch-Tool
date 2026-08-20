import * as React from "react"

import type { JsonRecord, Notify } from "@/lib/app-types"
import { safeMessage } from "@/lib/error-message"
import { clone, nowIso } from "@/lib/value-utils"
import {
  promptCatalogAdapter,
  promptRouteAdminAdapter,
} from "@/features/prompt-studio/prompt-studio-adapters"
import {
  routeModulesFromCatalogSummary,
  withoutRetiredCatalogEnhancers,
  type RouteModule,
  type RoutePreset,
} from "@/features/prompt-studio/presets/prompt-preset-model"
import { readStoredPresets } from "@/features/prompt-studio/presets/use-prompt-preset-state"
import {
  DEFAULT_ALLOWED_TARGET_FIELDS,
  normalizeRouteModule,
  routeModulesEqual,
  validateRouteModule,
} from "@/services/route-module-workbench.mjs"
import { makeTemplateBinding } from "@/features/prompt-studio/templates/template-drafts.mjs"
import {
  acceptFormalConflict,
  createFormalModuleBaseline,
  reconcileFormalModuleDraft,
} from "@/services/formal-module-draft.mjs"
import { createLatestRequestGate } from "@/services/latest-request-gate.mjs"
import { areJsonDtosEqual } from "@/services/json-dto-equality.mjs"

type FormalConflict = {
  catalogFingerprint: string
  kind: string
  registered: RouteModule | null
}

type FormalBaseline = {
  catalogFingerprint: string
  module: RouteModule
  revision: number
}

type UseRouteFormalRegistryOptions = {
  active: boolean
  activePreset: RoutePreset | null
  activePresetId: string
  module: RouteModule | null
  notify: Notify
  presets: RoutePreset[]
  selectedModuleId: string | null
  setBusy: React.Dispatch<React.SetStateAction<boolean>>
  setDeleteBranchOpen: React.Dispatch<React.SetStateAction<boolean>>
  setModule: React.Dispatch<React.SetStateAction<RouteModule | null>>
  setPresets: React.Dispatch<React.SetStateAction<RoutePreset[]>>
  setSelectedModuleId: React.Dispatch<React.SetStateAction<string | null>>
  targetFields: string[]
}

const formalDraftKey = (presetId: string, moduleId: string) => `${presetId}:${moduleId}`

const reuseUnchangedModule = (current: RouteModule, next: RouteModule) =>
  routeModulesEqual(current, next) ? current : next

export function useRouteFormalRegistry({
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
}: UseRouteFormalRegistryOptions) {
  const [catalogStatus, setCatalogStatus] = React.useState<JsonRecord | null>(null)
  const [formalConflicts, setFormalConflicts] = React.useState<Record<string, FormalConflict>>({})
  const refreshGate = React.useRef(createLatestRequestGate())
  const mutationInFlight = React.useRef(false)
  const formalBaselines = React.useRef(new Map<string, FormalBaseline>())
  const formalConflictsRef = React.useRef(formalConflicts)
  const presetsRef = React.useRef(presets)
  const activePresetIdRef = React.useRef(activePresetId)
  const selectedModuleIdRef = React.useRef(selectedModuleId)

  presetsRef.current = presets
  activePresetIdRef.current = activePresetId
  selectedModuleIdRef.current = selectedModuleId
  formalConflictsRef.current = formalConflicts

  const refreshCatalog = React.useCallback(async () => {
    const token = refreshGate.current.begin()
    try {
      const status = await promptCatalogAdapter.getStatus()
      if (!refreshGate.current.isCurrent(token)) return null

      const registered = routeModulesFromCatalogSummary(status.catalogSummary)
      const registeredById = new Map(registered.map((entry) => [String(entry.id), entry]))
      const nextBaselines = new Map(formalBaselines.current)
      const nextConflicts: Record<string, FormalConflict> = {}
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
            baseline: baseline as any,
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
          return reuseUnchangedModule(entry, reconciled.draft)
        })
        const modulesUnchanged = nextModules.length === preset.modules.length
          && nextModules.every((entry, index) => entry === preset.modules[index])
        return modulesUnchanged ? preset : { ...preset, modules: nextModules }
      })

      formalBaselines.current = nextBaselines
      if (!areJsonDtosEqual(formalConflictsRef.current, nextConflicts)) {
        formalConflictsRef.current = nextConflicts
        setFormalConflicts(nextConflicts)
      }
      setCatalogStatus((current) => areJsonDtosEqual(current, status) ? current : status)
      if (nextPresets.length !== presetsRef.current.length
        || nextPresets.some((preset, index) => preset !== presetsRef.current[index])) {
        presetsRef.current = nextPresets
        setPresets(nextPresets)
      }
      const active = nextPresets.find((preset) => preset.id === activePresetIdRef.current)
      const selected = active?.modules.find((entry) => entry.id === selectedModuleIdRef.current) ?? null
      if (selected) setModule((current) => current && routeModulesEqual(current, selected) ? current : clone(selected))
      return status
    } catch (error) {
      if (refreshGate.current.isCurrent(token)) notify(safeMessage(error, "正式提示词注册表读取失败"), "error")
      return null
    }
  }, [notify, setModule, setPresets])

  React.useEffect(() => {
    if (active) void refreshCatalog()
    return () => refreshGate.current.invalidate()
  }, [active, refreshCatalog])

  const activeFormalConflict = selectedModuleId
    ? formalConflicts[formalDraftKey(activePresetId, selectedModuleId)] ?? null
    : null

  const resolveFormalConflict = React.useCallback((keepLocalDraft: boolean) => {
    if (!module || !activeFormalConflict) return
    const key = formalDraftKey(activePresetId, String(module.id))
    const accepted = acceptFormalConflict({ conflict: activeFormalConflict, keepLocalDraft, localDraft: module })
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
      return
    }

    setPresets((items) => items.map((preset) => preset.id === activePresetId ? {
      ...preset,
      revision: preset.revision + 1,
      updatedAt: nowIso(),
      modules: preset.modules.filter((entry) => entry.id !== module.id),
    } : preset))
    setSelectedModuleId(null)
    setModule(null)
    notify("正式分支已被删除，本地旧草稿已移出当前预设", "warning")
  }, [activeFormalConflict, activePresetId, module, notify, setModule, setPresets, setSelectedModuleId])

  const deleteBranch = React.useCallback(async () => {
    if (!module || mutationInFlight.current) return
    if (activeFormalConflict) {
      notify("正式分支已在其他位置变化，请先处理版本冲突", "warning")
      return
    }
    mutationInFlight.current = true
    setBusy(true)
    try {
      const formal = (catalogStatus?.catalogSummary?.conditionModules ?? [])
        .some((entry: RouteModule) => entry.id === module.id)
      if (formal && catalogStatus) {
        const key = formalDraftKey(activePresetId, String(module.id))
        const baseline = formalBaselines.current.get(key)
        if (!baseline) throw new Error("尚未取得该正式分支的草稿基线，请刷新后重试")
        await promptRouteAdminAdapter.remove(module.id, {
          expectedCatalogFingerprint: baseline.catalogFingerprint,
        })
        formalBaselines.current.delete(key)
        await refreshCatalog()
      }
      setPresets((items) => items.map((preset) => preset.id === activePresetId ? {
        ...preset,
        revision: preset.revision + 1,
        modules: preset.modules.filter((entry) => entry.id !== module.id),
        updatedAt: nowIso(),
      } : preset))
      setSelectedModuleId(null)
      setModule(null)
      notify(formal ? "正式分支已从注册表删除" : "当前预设中的分支已删除")
    } catch (error) {
      if ((error as { code?: string })?.code === "CATALOG_CONFLICT") await refreshCatalog()
      notify(safeMessage(error, "分支删除失败"), "error")
    } finally {
      mutationInFlight.current = false
      setBusy(false)
      setDeleteBranchOpen(false)
    }
  }, [activeFormalConflict, activePresetId, catalogStatus, module, notify, refreshCatalog, setBusy, setDeleteBranchOpen, setModule, setPresets, setSelectedModuleId])

  const saveFormal = React.useCallback(async () => {
    if (!module || !catalogStatus || mutationInFlight.current) return
    if (activeFormalConflict) {
      notify("正式分支已在其他位置变化，请先选择载入正式版本或保留本地草稿", "warning")
      return
    }
    const customTargetFields = [...new Set<string>(module.operations
      .filter((operation: JsonRecord) => operation.op !== "replaceWith")
      .map((operation: JsonRecord) => String(operation.field || "").trim())
      .filter((field: string) => field && !DEFAULT_ALLOWED_TARGET_FIELDS.includes(field)))]
    const { customTargetFields: _stale, ...origin } = module.origin ?? { kind: "prompt-studio" }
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

    const validation = validateRouteModule({ ...module, origin, templateBinding }, { allowedTargetFields: targetFields })
    if (!validation.valid) {
      notify(validation.errors[0]?.message || "请先补全分支条件和提示词修改", "error")
      return
    }
    mutationInFlight.current = true
    setBusy(true)
    try {
      const key = formalDraftKey(activePresetId, String(module.id))
      const formal = (catalogStatus.catalogSummary?.conditionModules ?? [])
        .some((entry: RouteModule) => entry.id === module.id)
      const baseline = formalBaselines.current.get(key)
      if (formal && !baseline) throw new Error("尚未取得该正式分支的草稿基线，请刷新后重试")
      const receipt = await promptRouteAdminAdapter.save(validation.module, {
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
      if ((error as { code?: string })?.code === "CATALOG_CONFLICT") await refreshCatalog()
      notify(safeMessage(error, "正式分支保存失败"), "error")
    } finally {
      mutationInFlight.current = false
      setBusy(false)
    }
  }, [activeFormalConflict, activePreset?.templates, activePresetId, catalogStatus, module, notify, refreshCatalog, setBusy, setModule, setPresets, targetFields])

  return {
    activeFormalConflict,
    catalogStatus,
    deleteBranch,
    refreshCatalog,
    resolveFormalConflict,
    saveFormal,
  }
}
