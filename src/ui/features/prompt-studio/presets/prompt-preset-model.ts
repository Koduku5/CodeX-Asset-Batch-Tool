import type { JsonRecord } from "@/lib/app-types"
import { initialDerivationPresets, validateDerivationPresets } from "../../../../shared/derivation-preset-contract.mjs"
import {
  normalizeRouteModule,
  routeModulesEqual,
} from "@/services/route-module-workbench.mjs"
import {
  decodeStoredPresetState as decodeStoredPresetStateValue,
  RETIRED_STARTER_PRESET_IDS as RETIRED_STARTER_PRESET_IDS_VALUE,
  withoutRetiredCatalogEnhancers as withoutRetiredCatalogEnhancersValue,
  withoutRetiredStarterPresets as withoutRetiredStarterPresetsValue,
} from "@/features/prompt-studio/presets/prompt-preset-codec.mjs"
import {
  MAX_PROMPT_PRESET_COUNT,
  MAX_PROMPT_PRESET_NAME_LENGTH,
  MAX_PROMPT_PRESET_SOURCE_LENGTH,
  MAX_PROMPT_PRESET_STATE_BYTES,
  MAX_PROMPT_PRESET_UPDATED_AT_LENGTH,
  PROMPT_PRESET_ID_PATTERN,
} from "../../../../shared/prompt-preset-state-contract.mjs"

export const PRESET_STORAGE_KEY = "ka-prompt-studio.route-presets.v3"
export const LEGACY_PRESET_STORAGE_KEY = "ka-prompt-studio.route-presets.v2"
export const ACTIVE_PRESET_STORAGE_KEY = "ka-prompt-studio.active-route-preset.v1"

const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T

export type RouteModule = JsonRecord
export type DerivationPreset = { id: string; version: number; title: string; instruction: string; outputPurpose: string; aspectRatio: string }

export type RoutePreset = {
  id: string
  name: string
  revision: number
  source: string
  updatedAt: string
  templates: unknown
  modules: RouteModule[]
  derivationPresets?: DerivationPreset[]
}

export type PendingPortablePresetImport = {
  fileName: string
  presetIndex: number | null
  presetId: string | null
  preset: RoutePreset
  identityMode: "stable-id" | "id-or-name"
  preferredActivePresetId?: string
}

export type PendingRouteImport = {
  mode: "preset" | "branch"
  presets: PendingPortablePresetImport[]
  modules: RouteModule[]
  conflictNames: string[]
  newNames: string[]
  sameNames: string[]
  targetPresetId: string | null
  protectedPresetIds: string[]
  stateGeneration: number
}

export function makeInitialPresets(
  registered: RouteModule[],
  legacyTemplates: unknown,
  updatedAt: string,
): RoutePreset[] {
  return [
    { id: "workspace", name: "本机工作设置", revision: 1, source: "本机", updatedAt, templates: legacyTemplates, modules: clone(registered), derivationPresets: initialDerivationPresets() as DerivationPreset[] },
  ]
}

export function routeModulesFromCatalogSummary(summary: JsonRecord | null | undefined): RouteModule[] {
  if (!summary) return []
  return (summary.conditionModules ?? []).map(normalizeRouteModule)
}

export const RETIRED_STARTER_PRESET_IDS = RETIRED_STARTER_PRESET_IDS_VALUE
export const withoutRetiredCatalogEnhancers = withoutRetiredCatalogEnhancersValue as (
  modules: RouteModule[],
) => RouteModule[]
export const withoutRetiredStarterPresets = withoutRetiredStarterPresetsValue as (
  presets: RoutePreset[],
) => RoutePreset[]
export const decodeStoredPresetState = decodeStoredPresetStateValue as (
  value: any,
  registered: RouteModule[],
  legacyTemplates: unknown,
) => { presets: RoutePreset[]; activePresetId: string }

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
    try { validateDerivationPresets(preset.derivationPresets) } catch (error) { return error instanceof Error ? error.message : "衍生预设无效" }
  }
  try {
    const serialized = JSON.stringify({ version: 1, activePresetId, presets })
    if (new TextEncoder().encode(serialized).byteLength > MAX_PROMPT_PRESET_STATE_BYTES) return "预设总大小超过 4 MiB，尚未写入磁盘"
  } catch {
    return "预设内容无法序列化"
  }
  return null
}

export function routePresetModulesEqual(left: RoutePreset, right: RoutePreset) {
  if (left.modules.length !== right.modules.length) return false
  const leftModules = [...left.modules].sort((a, b) => String(a.id).localeCompare(String(b.id)))
  const rightModules = [...right.modules].sort((a, b) => String(a.id).localeCompare(String(b.id)))
  return leftModules.every((entry, index) => routeModulesEqual(entry, rightModules[index]))
    && JSON.stringify(canonicalJson(left.templates)) === JSON.stringify(canonicalJson(right.templates))
    && JSON.stringify(canonicalJson(left.derivationPresets ?? [])) === JSON.stringify(canonicalJson(right.derivationPresets ?? []))
}

export function canonicalJson(value: any): any {
  if (Array.isArray(value)) return value.map(canonicalJson)
  if (!value || typeof value !== "object") return value
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalJson(value[key])]))
}

export function routePresetNameKey(value: string) {
  return value.trim().replace(/\s+/gu, " ").toLocaleLowerCase("zh-CN")
}
