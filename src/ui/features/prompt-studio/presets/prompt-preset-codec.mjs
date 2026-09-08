import { normalizeRouteModule } from '../../../services/route-module-workbench.mjs'
import { initialDerivationPresets, validateDerivationPresets } from '../../../../shared/derivation-preset-contract.mjs'

export const RETIRED_STARTER_PRESET_IDS = new Set(['highway-a', 'highway-b'])

export function withoutRetiredCatalogEnhancers(modules) {
  return modules.filter((entry) => entry.origin?.kind !== 'catalog-enhancer')
}

export function withoutRetiredStarterPresets(presets) {
  return presets.filter((preset) => !RETIRED_STARTER_PRESET_IDS.has(preset.id))
}

export function decodeStoredPresetState(value, _registered, legacyTemplates) {
  const payload = value?.version === 1 && Array.isArray(value.presets)
    ? value
    : [2, 3].includes(value?.version) && Array.isArray(value.presets)
      ? { ...value, activePresetId: 'workspace' }
      : null
  if (!payload?.presets.length) throw new Error('预设状态中没有预设')
  const retainedPresets = withoutRetiredStarterPresets(payload.presets)
  if (!retainedPresets.length) throw new Error('预设状态中没有可用预设')
  const presets = retainedPresets.map((preset) => ({
    ...preset,
    revision: Math.max(1, Number.parseInt(String(preset.revision || 1), 10) || 1),
    templates: preset.templates ?? (preset.id === 'workspace' ? legacyTemplates : {}),
    derivationPresets: validateDerivationPresets(preset.derivationPresets ?? (preset.id === 'workspace' ? initialDerivationPresets() : [])),
    modules: Array.isArray(preset.modules)
      ? withoutRetiredCatalogEnhancers(preset.modules.map(normalizeRouteModule))
      : [],
  }))
  const requestedActivePresetId = String(payload.activePresetId || '')
  return {
    presets,
    activePresetId: presets.some((preset) => preset.id === requestedActivePresetId)
      ? requestedActivePresetId
      : presets[0].id,
  }
}
