import {
  normalizeRouteModule,
  parseRouteExchangeArtifact,
  routeModulesEqual,
} from "@/services/route-module-workbench.mjs"
import {
  decodePortablePresetFiles,
  planPortablePresetImport,
} from "@/services/portable-preset-import.mjs"
import {
  type PendingRouteImport,
  type RouteModule,
  type RoutePreset,
} from "@/features/prompt-studio/presets/prompt-preset-model"

type RouteImportMode = "preset" | "branch"
type ParsedRouteArtifact = {
  artifact: ReturnType<typeof parseRouteExchangeArtifact>
  fileName: string
}

async function readBranchArtifacts(files: FileList | readonly File[]): Promise<ParsedRouteArtifact[]> {
  const selectedFiles = Array.from(files)
  const parsed: ParsedRouteArtifact[] = []
  for (const file of selectedFiles) {
    if (file.size > 5 * 1024 * 1024) throw new Error(`${file.name} 超过 5 MB，未执行本次导入`)
    parsed.push({ fileName: file.name, artifact: parseRouteExchangeArtifact(await file.text()) })
  }
  if (parsed.some(({ artifact }) => artifact.type === "preset-package")) {
    throw new Error("导入分支只能选择分支文件；预设文件请从上方“导入预设”进入")
  }
  return parsed
}

function planBranchImports(parsed: ParsedRouteArtifact[], activePreset: RoutePreset | null) {
  const conflictNames = new Set<string>()
  const newNames = new Set<string>()
  const sameNames = new Set<string>()
  const incomingModules: RouteModule[] = []
  const grouped = new Map<string, { fileName: string; module: RouteModule }[]>()

  for (const { fileName, artifact } of parsed) {
    const entries = artifact.type === "branch-file" ? [artifact.value.module] : artifact.value.modules
    for (const entry of entries.map(normalizeRouteModule)) {
      grouped.set(entry.id, [...(grouped.get(entry.id) ?? []), { fileName, module: entry }])
    }
  }
  for (const entries of grouped.values()) {
    const chosen = entries.at(-1)!.module
    const distinctVersions = entries.filter((entry, index) => !entries.slice(0, index).some((earlier) => routeModulesEqual(earlier.module, entry.module)))
    const current = activePreset?.modules.find((entry) => entry.id === chosen.id)
    if (distinctVersions.length > 1) {
      conflictNames.add(`${chosen.displayName}（所选文件中有 ${distinctVersions.length} 个版本）`)
      incomingModules.push(chosen)
    } else if (!current) {
      newNames.add(chosen.displayName)
      incomingModules.push(chosen)
    } else if (routeModulesEqual(current, chosen)) {
      sameNames.add(chosen.displayName)
    } else {
      conflictNames.add(chosen.displayName)
      incomingModules.push(chosen)
    }
  }
  return { conflictNames, incomingModules, newNames, sameNames }
}

export async function planRouteImport({ activePreset, files, mode, presets, stateGeneration }: {
  activePreset: RoutePreset | null
  files: FileList | readonly File[]
  mode: RouteImportMode
  presets: RoutePreset[]
  stateGeneration: number
}): Promise<PendingRouteImport | null> {
  if (!files.length) return null
  const decodedPresets = mode === "preset"
    ? await decodePortablePresetFiles(files)
    : null
  const presetPlan = decodedPresets
    ? planPortablePresetImport(decodedPresets, presets)
    : null
  if (mode === "preset") return {
    mode,
    presets: presetPlan?.incoming ?? [],
    modules: [],
    conflictNames: [...(presetPlan?.conflictNames ?? [])],
    newNames: [...(presetPlan?.newNames ?? [])],
    sameNames: [...(presetPlan?.sameNames ?? [])],
    targetPresetId: presetPlan?.preferredPresetId ?? null,
    protectedPresetIds: presetPlan?.protectedPresetIds ?? [],
    stateGeneration,
  }

  if (!activePreset) throw new Error("请先选择一个预设，再导入分支")
  const branchPlan = planBranchImports(await readBranchArtifacts(files), activePreset)
  return {
    mode,
    presets: [],
    modules: branchPlan.incomingModules,
    conflictNames: [...branchPlan.conflictNames],
    newNames: [...branchPlan.newNames],
    sameNames: [...branchPlan.sameNames],
    targetPresetId: activePreset?.id ?? null,
    protectedPresetIds: [],
    stateGeneration,
  }
}
