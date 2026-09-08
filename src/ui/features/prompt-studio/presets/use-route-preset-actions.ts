import * as React from "react"

import { MAX_PROMPT_PRESET_NAME_LENGTH } from "../../../../shared/prompt-preset-state-contract.mjs"

import { planRouteImport } from "@/features/prompt-studio/presets/route-import-planner"
import { createRoutePresetPackage } from "@/services/route-module-workbench.mjs"
import {
  applyRoutePresetImport,
  prepareRoutePresetImport,
} from "@/services/route-preset-import-operation.mjs"
import {
  PendingRouteImport,
  RouteModule,
  RoutePreset,
} from "@/features/prompt-studio/presets/prompt-preset-model"
import type { Notify } from "@/lib/app-types"
import { safeMessage } from "@/lib/error-message"
import { downloadJson } from "@/lib/json-download"
import { nowIso, uniqueId } from "@/lib/value-utils"
import {
  routePresetNameKey,
} from "@/features/prompt-studio/presets/prompt-preset-model"
import { createPresetImportState } from "@/services/preset-import-state.mjs"

type UseRoutePresetActionsOptions = {
  activePreset: RoutePreset | null
  activePresetId: string
  notify: Notify
  presets: RoutePreset[]
  setActivePresetId: React.Dispatch<React.SetStateAction<string>>
  setModule?: React.Dispatch<React.SetStateAction<RouteModule | null>>
  setPresets: React.Dispatch<React.SetStateAction<RoutePreset[]>>
  setSelectedModuleId?: React.Dispatch<React.SetStateAction<string | null>>
}

export function useRoutePresetActions({
  activePreset, activePresetId, notify, presets, setActivePresetId, setModule, setPresets,
  setSelectedModuleId,
}: UseRoutePresetActionsOptions) {
  const [deletePresetId, setDeletePresetId] = React.useState<string | null>(null)
  const [renameOpen, setRenameOpen] = React.useState(false)
  const [renameValue, setRenameValue] = React.useState("")
  const [newPresetOpen, setNewPresetOpen] = React.useState(false)
  const [newPresetValue, setNewPresetValue] = React.useState("")
  const [exportOpen, setExportOpen] = React.useState(false)
  const [exportValue, setExportValue] = React.useState("")
  const [pendingImport, setPendingImport] = React.useState<PendingRouteImport | null>(null)
  const presetImportRef = React.useRef<HTMLInputElement>(null)
  const importStateRef = React.useRef<ReturnType<typeof createPresetImportState> | null>(null)
  if (!importStateRef.current) importStateRef.current = createPresetImportState(presets, activePresetId)
  importStateRef.current.observe(presets, activePresetId)

  const updatePresets = React.useCallback<React.Dispatch<React.SetStateAction<RoutePreset[]>>>((next) => {
    const current = importStateRef.current!.current().presets as RoutePreset[]
    const resolved = typeof next === "function" ? next(current) : next
    importStateRef.current!.commitPresets(resolved)
    setPresets(resolved)
  }, [setPresets])

  const updateActivePresetId = React.useCallback<React.Dispatch<React.SetStateAction<string>>>((next) => {
    const current = importStateRef.current!.current().activePresetId
    const resolved = typeof next === "function" ? next(current) : next
    importStateRef.current!.commitActivePresetId(resolved)
    setActivePresetId(resolved)
  }, [setActivePresetId])

  const createPreset = () => {
    const name = newPresetValue.trim()
    if (!name) return
    if (name.length > MAX_PROMPT_PRESET_NAME_LENGTH) {
      notify(`预设名称不能超过 ${MAX_PROMPT_PRESET_NAME_LENGTH} 个字符`, "error")
      return
    }
    if (presets.some((preset) => routePresetNameKey(preset.name) === routePresetNameKey(name))) {
      notify("已有同名预设，请换一个名称", "error")
      return
    }
    const next: RoutePreset = {
      id: uniqueId("preset"),
      name,
      revision: 1,
      source: "本机新建",
      updatedAt: nowIso(),
      templates: {},
      modules: [],
      derivationPresets: [],
    }
    updatePresets((items) => [...items, next])
    updateActivePresetId(next.id)
    setSelectedModuleId?.(null)
    setModule?.(null)
    setNewPresetOpen(false)
    setNewPresetValue("")
    notify(`已新建独立预设“${name}”`)
  }

  const deletePreset = () => {
    if (!deletePresetId || presets.length <= 1) return
    const deleting = presets.find((preset) => preset.id === deletePresetId)
    const next = presets.filter((preset) => preset.id !== deletePresetId)
    updatePresets(next)
    if (activePresetId === deletePresetId) updateActivePresetId(next[0].id)
    setDeletePresetId(null)
    notify(`预设“${deleting?.name ?? ""}”已删除`)
  }

  const renamePreset = () => {
    const name = renameValue.trim()
    if (!name || !activePreset) return
    if (name.length > MAX_PROMPT_PRESET_NAME_LENGTH) {
      notify(`预设名称不能超过 ${MAX_PROMPT_PRESET_NAME_LENGTH} 个字符`, "error")
      return
    }
    if (presets.some((preset) => preset.id !== activePreset.id && preset.name.trim().toLocaleLowerCase("zh-CN") === name.toLocaleLowerCase("zh-CN"))) {
      notify("已有同名预设，请换一个名称", "error")
      return
    }
    updatePresets((items) => items.map((preset) => preset.id === activePreset.id ? { ...preset, name, revision: preset.revision + 1, updatedAt: nowIso() } : preset))
    setRenameOpen(false)
    notify("预设已重命名")
  }

  const exportPreset = async () => {
    if (!activePreset) return
    const name = exportValue.trim() || activePreset.name
    try {
      const artifact = createRoutePresetPackage({
        preset: { id: activePreset.id, name, revision: activePreset.revision },
        modules: activePreset.modules,
        templates: activePreset.templates as any,
        derivationPresets: activePreset.derivationPresets,
        source: { app: "KA Prompt Studio" },
      })
      const result = await downloadJson(`${name}.ka-prompt-preset.json`, artifact)
      if (!result.saved) {
        notify("已取消导出", "warning")
        return
      }
      setExportOpen(false)
      notify(`当前预设已导出：${result.fileName}`)
    } catch (error) {
      notify(safeMessage(error, "当前预设导出失败"), "error")
    }
  }

  const applyImportedArtifacts = (incoming: PendingRouteImport) => {
    const result = applyRoutePresetImport({
      incoming,
      importState: importStateRef.current!,
      commitPresets: (nextPresets: RoutePreset[]) => updatePresets(nextPresets),
      commitActivePresetId: (presetId: string) => updateActivePresetId(presetId),
      selectModule: (selectedModule: RouteModule | null) => {
        setSelectedModuleId?.(selectedModule?.id ?? null)
        setModule?.(selectedModule)
      },
      nowIso,
    })
    setPendingImport(null)
    if (result.kind === "stale") {
      notify("预设或当前选择在导入确认期间发生了变化；本次未写入，请重新选择文件后重试", "warning")
      return
    }
    if (result.kind === "error") {
      notify(safeMessage(
        result.error,
        incoming.mode === "preset"
          ? "预设身份冲突，未写入任何内容"
          : "导入后的预设超过可保存范围；本次未写入任何内容",
      ), "error")
      return
    }
    if (result.kind === "selection-missing") {
      notify(incoming.mode === "preset"
        ? "状态文件声明的当前预设无法恢复；本次未切换预设"
        : "目标预设在导入确认期间已被删除；本次未写入，请重新选择文件后重试", "warning")
      return
    }
    if (result.kind === "preset-applied") {
      notify(incoming.presets.length
        ? `已导入 ${incoming.presets.length} 个预设${incoming.sameNames.length ? `，跳过 ${incoming.sameNames.length} 个相同项` : ""}${incoming.conflictNames.length ? "，冲突项已按确认覆盖" : ""}`
        : "")
      return
    }
    if (result.kind === "preset-selection-restored") {
      notify(`预设内容与本机相同；已恢复状态文件中的当前预设“${result.selectedPreset.name}”`)
      return
    }
    if (result.kind === "branch-applied") {
      notify(`已导入 ${incoming.modules.length} 个分支${incoming.sameNames.length ? `，跳过 ${incoming.sameNames.length} 个相同项` : ""}${incoming.conflictNames.length ? "，相同唯一编号已按确认覆盖" : ""}`)
    }
  }

  const importArtifacts = async (files: FileList | readonly File[], mode: "preset" | "branch") => {
    const snapshot = importStateRef.current!.snapshot()
    const prepared = await prepareRoutePresetImport({
      activePresetFallback: activePreset,
      importState: importStateRef.current!,
      planRouteImport,
      snapshot,
      files,
      mode,
    })
    if (prepared.kind === "none") return
    if (prepared.kind === "stale") {
      notify("导入解析期间预设或当前选择发生了变化；本次未写入，请重新选择文件后重试", "warning")
      return
    }
    if (prepared.kind === "error") {
      notify(safeMessage(prepared.error, "文件不是有效的路由预设或分支文件"), "error")
      return
    }
    if (prepared.kind === "unchanged") {
      notify(`未写入：所选${mode === "preset" ? "预设" : "分支"}与本机内容相同`, "warning")
      return
    }
    if (prepared.kind === "pending") {
      setPendingImport(prepared.batch)
      return
    }
    applyImportedArtifacts(prepared.batch)
  }

  return {
    applyImportedArtifacts, createPreset, deletePreset, deletePresetId, exportOpen, exportPreset,
    exportValue, importArtifacts, newPresetOpen, newPresetValue, pendingImport, presetImportRef,
    renameOpen, renamePreset, renameValue, setDeletePresetId, setExportOpen, setExportValue,
    setNewPresetOpen, setNewPresetValue, setPendingImport, setRenameOpen, setRenameValue,
  }
}

export type RoutePresetActions = ReturnType<typeof useRoutePresetActions>
