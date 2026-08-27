import * as React from "react"

import { MAX_PROMPT_PRESET_NAME_LENGTH } from "../../../../shared/prompt-preset-state-contract.mjs"

import { planRouteImport } from "@/features/prompt-studio/presets/route-import-planner"
import { createRoutePresetPackage, routePresetMergeTargetIndex } from "@/services/route-module-workbench.mjs"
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
  setModule: React.Dispatch<React.SetStateAction<RouteModule | null>>
  setPresets: React.Dispatch<React.SetStateAction<RoutePreset[]>>
  setSelectedModuleId: React.Dispatch<React.SetStateAction<string | null>>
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
    }
    updatePresets((items) => [...items, next])
    updateActivePresetId(next.id)
    setSelectedModuleId(null)
    setModule(null)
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
    if (incoming.mode === "preset" && incoming.presets.length) {
      try {
        const next = [...(importStateRef.current!.current().presets as RoutePreset[])]
        for (const preset of incoming.presets) {
          const conflict = routePresetMergeTargetIndex(preset, next)
          if (conflict >= 0) next[conflict] = preset
          else next.push(preset)
        }
        updatePresets(next)
      } catch (error) {
        setPendingImport(null)
        notify(safeMessage(error, "预设身份冲突，未写入任何内容"), "error")
        return
      }
      const selectedPreset = incoming.presets.at(-1)!
      const selectedModule = selectedPreset.modules[0] ?? null
      updateActivePresetId(selectedPreset.id)
      setSelectedModuleId(selectedModule?.id ?? null)
      setModule(selectedModule)
      notify(`已导入 ${incoming.presets.length} 个预设${incoming.sameNames.length ? `，跳过 ${incoming.sameNames.length} 个相同项` : ""}${incoming.conflictNames.length ? "，冲突项已按确认覆盖" : ""}`)
    }
    if (incoming.mode === "branch" && incoming.modules.length && incoming.targetPresetId) {
      if (!(importStateRef.current!.current().presets as RoutePreset[])
        .some((preset) => preset.id === incoming.targetPresetId)) {
        setPendingImport(null)
        notify("目标预设在导入确认期间已被删除；本次未写入，请重新选择文件后重试", "warning")
        return
      }
      updatePresets((current) => current.map((preset) => preset.id === incoming.targetPresetId ? {
        ...preset,
        revision: preset.revision + 1,
        updatedAt: nowIso(),
        modules: [...new Map([...preset.modules, ...incoming.modules].map((entry) => [entry.id, entry])).values()],
      } : preset))
      updateActivePresetId(incoming.targetPresetId)
      setSelectedModuleId(incoming.modules[0].id)
      setModule(incoming.modules[0])
      notify(`已导入 ${incoming.modules.length} 个分支${incoming.sameNames.length ? `，跳过 ${incoming.sameNames.length} 个相同项` : ""}${incoming.conflictNames.length ? "，相同唯一编号已按确认覆盖" : ""}`)
    }
    setPendingImport(null)
  }

  const importArtifacts = async (files: FileList | readonly File[], mode: "preset" | "branch") => {
    try {
      const snapshot = importStateRef.current!.snapshot()
      const snapshotPresets = snapshot.presets as RoutePreset[]
      const snapshotActivePreset = snapshotPresets.find((preset) => preset.id === snapshot.activePresetId)
        ?? activePreset
      const batch = await planRouteImport({
        activePreset: snapshotActivePreset,
        files,
        mode,
        presets: snapshotPresets,
      })
      if (!batch) return
      if (!importStateRef.current!.isCurrent(snapshot.generation)) {
        notify("导入解析期间预设或当前选择发生了变化；本次未写入，请重新选择文件后重试", "warning")
        return
      }
      if (!batch.presets.length && !batch.modules.length) {
        notify(`未写入：所选${mode === "preset" ? "预设" : "分支"}与本机内容相同`, "warning")
        return
      }
      if (batch.conflictNames.length) setPendingImport(batch)
      else applyImportedArtifacts(batch)
    } catch (error) { notify(safeMessage(error, "文件不是有效的路由预设或分支文件"), "error") }
  }

  return {
    applyImportedArtifacts, createPreset, deletePreset, deletePresetId, exportOpen, exportPreset,
    exportValue, importArtifacts, newPresetOpen, newPresetValue, pendingImport, presetImportRef,
    renameOpen, renamePreset, renameValue, setDeletePresetId, setExportOpen, setExportValue,
    setNewPresetOpen, setNewPresetValue, setPendingImport, setRenameOpen, setRenameValue,
  }
}

export type RoutePresetActions = ReturnType<typeof useRoutePresetActions>
