import * as React from "react"

import { readLegacyTemplateDrafts } from "@/features/prompt-studio/template-drafts.mjs"
import {
  ACTIVE_PRESET_STORAGE_KEY,
  LEGACY_PRESET_STORAGE_KEY,
  PRESET_STORAGE_KEY,
} from "@/features/workbench/workbench-constants"
import type {
  JsonRecord,
  PromptPresetContextValue,
  RouteModule,
  RoutePreset,
} from "@/features/workbench/workbench-types"
import { clone, nowIso } from "@/features/workbench/workbench-utils"
import {
  normalizeRouteModule,
  routeModulesEqual,
} from "@/services/route-module-workbench.mjs"
import {
  MAX_PROMPT_PRESET_COUNT,
  MAX_PROMPT_PRESET_NAME_LENGTH,
  MAX_PROMPT_PRESET_SOURCE_LENGTH,
  MAX_PROMPT_PRESET_STATE_BYTES,
  MAX_PROMPT_PRESET_UPDATED_AT_LENGTH,
  PROMPT_PRESET_ID_PATTERN,
} from "../../../shared/prompt-preset-state-contract.mjs"

export function makeInitialPresets(registered: RouteModule[]): RoutePreset[] {
  const legacyTemplates = readLegacyTemplateDrafts()
  return [
    { id: "workspace", name: "本机工作设置", revision: 1, source: "本机", updatedAt: nowIso(), templates: legacyTemplates, modules: clone(registered) },
  ]
}

export function routeModulesFromCatalogSummary(summary: JsonRecord | null | undefined): RouteModule[] {
  if (!summary) return []
  return (summary.conditionModules ?? []).map(normalizeRouteModule)
}

export function withoutRetiredCatalogEnhancers(modules: RouteModule[]) {
  return modules.filter((entry) => entry.origin?.kind !== "catalog-enhancer")
}

export const RETIRED_STARTER_PRESET_IDS = new Set(["highway-a", "highway-b"])

export function withoutRetiredStarterPresets(presets: RoutePreset[]) {
  return presets.filter((preset) => !RETIRED_STARTER_PRESET_IDS.has(preset.id))
}

export function readStoredPresets(registered: RouteModule[]): RoutePreset[] {
  try {
    const raw = localStorage.getItem(PRESET_STORAGE_KEY) || localStorage.getItem(LEGACY_PRESET_STORAGE_KEY)
    if (!raw) return makeInitialPresets(registered)
    return decodeStoredPresetState(JSON.parse(raw), registered).presets
  } catch {
    return makeInitialPresets(registered)
  }
}

export function decodeStoredPresetState(value: any, registered: RouteModule[]) {
  const payload = value?.version === 1 && Array.isArray(value.presets)
    ? value
    : [2, 3].includes(value?.version) && Array.isArray(value.presets)
      ? { ...value, activePresetId: "workspace" }
      : null
  if (!payload?.presets.length) throw new Error("预设状态中没有预设")
  const legacyTemplates = readLegacyTemplateDrafts()
  const retainedPresets = withoutRetiredStarterPresets(payload.presets)
  if (!retainedPresets.length) throw new Error("预设状态中没有可用预设")
  const presets = retainedPresets.map((preset: RoutePreset) => ({
    ...preset,
    revision: Math.max(1, Number.parseInt(String(preset.revision || 1), 10) || 1),
    templates: preset.templates ?? (preset.id === "workspace" ? legacyTemplates : {}),
    modules: Array.isArray(preset.modules)
      ? withoutRetiredCatalogEnhancers(preset.modules.map(normalizeRouteModule))
      : [],
  }))
  const requestedActivePresetId = String(payload.activePresetId || "")
  return {
    presets,
    activePresetId: presets.some((preset) => preset.id === requestedActivePresetId)
      ? requestedActivePresetId
      : presets[0].id,
  }
}

export function validatePromptPresetPersistence(presets: RoutePreset[], activePresetId: string) {
  if (!presets.length || presets.length > MAX_PROMPT_PRESET_COUNT) return "预设数量超出可保存范围"
  if (!PROMPT_PRESET_ID_PATTERN.test(activePresetId) || !presets.some((preset) => preset.id === activePresetId)) return "当前预设编号无效"
  const ids = new Set<string>()
  for (const preset of presets) {
    if (!PROMPT_PRESET_ID_PATTERN.test(preset.id) || ids.has(preset.id)) return "预设包含无效或重复的稳定编号"
    if (!preset.name.trim() || preset.name.length > MAX_PROMPT_PRESET_NAME_LENGTH) return `预设名称不能超过 ${MAX_PROMPT_PRESET_NAME_LENGTH} 个字符`
    if (typeof preset.source !== "string" || preset.source.length > MAX_PROMPT_PRESET_SOURCE_LENGTH) return "预设来源信息过长"
    if (typeof preset.updatedAt !== "string" || preset.updatedAt.length > MAX_PROMPT_PRESET_UPDATED_AT_LENGTH) return "预设更新时间无效"
    if (!preset.templates || typeof preset.templates !== "object" || Array.isArray(preset.templates) || !Array.isArray(preset.modules)) return "预设内容结构无效"
    ids.add(preset.id)
  }
  try {
    const serialized = JSON.stringify({ version: 1, activePresetId, presets })
    if (new TextEncoder().encode(serialized).byteLength > MAX_PROMPT_PRESET_STATE_BYTES) return "预设总大小超过 4 MiB，尚未写入磁盘"
  } catch {
    return "预设内容无法序列化"
  }
  return null
}

export function savePresets(presets: RoutePreset[]) {
  try {
    localStorage.setItem(PRESET_STORAGE_KEY, JSON.stringify({ version: 3, presets }))
    return { saved: true as const }
  } catch (error) {
    return { saved: false as const, error }
  }
}

export function routePresetModulesEqual(left: RoutePreset, right: RoutePreset) {
  if (left.modules.length !== right.modules.length) return false
  const leftModules = [...left.modules].sort((a, b) => String(a.id).localeCompare(String(b.id)))
  const rightModules = [...right.modules].sort((a, b) => String(a.id).localeCompare(String(b.id)))
  return leftModules.every((entry, index) => routeModulesEqual(entry, rightModules[index]))
    && JSON.stringify(canonicalJson(left.templates)) === JSON.stringify(canonicalJson(right.templates))
}

export function canonicalJson(value: any): any {
  if (Array.isArray(value)) return value.map(canonicalJson)
  if (!value || typeof value !== "object") return value
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalJson(value[key])]))
}

export function routePresetNameKey(value: string) {
  return value.trim().replace(/\s+/gu, " ").toLocaleLowerCase("zh-CN")
}

export const PromptPresetContext = React.createContext<PromptPresetContextValue | null>(null)

export function usePromptPresets() {
  const context = React.useContext(PromptPresetContext)
  if (!context) throw new Error("Prompt preset context is unavailable")
  return context
}

export function readActivePresetId() {
  try {
    return localStorage.getItem(ACTIVE_PRESET_STORAGE_KEY) || "workspace"
  } catch {
    return "workspace"
  }
}
