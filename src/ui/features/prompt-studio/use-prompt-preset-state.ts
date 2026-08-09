import * as React from "react"

import {
  ACTIVE_PRESET_STORAGE_KEY,
} from "@/features/workbench/workbench-constants"
import type {
  RoutePreset,
} from "@/features/workbench/workbench-types"
import {
  decodeStoredPresetState,
  readActivePresetId,
  readStoredPresets,
  savePresets,
} from "@/features/prompt-studio/prompt-preset-store"
import {
  promptPresetStateAdapter,
} from "@/services/prompt-preset-state-adapter.mjs"

const saveLocalActivePreset = (activePresetId: string) => {
  try { localStorage.setItem(ACTIVE_PRESET_STORAGE_KEY, activePresetId) } catch { /* session state remains usable */ }
}

export function usePromptPresetState() {
  const [presets, setPresets] = React.useState<RoutePreset[]>(() => readStoredPresets([]))
  const [activePresetId, setActivePresetId] = React.useState(readActivePresetId)
  const [desktopPersistenceReady, setDesktopPersistenceReady] = React.useState(false)
  const desktopAvailable = React.useRef(promptPresetStateAdapter.isAvailable())

  React.useEffect(() => {
    if (!desktopAvailable.current) return
    let active = true
    void promptPresetStateAdapter.load().then((stored) => {
      if (!active) return
      if (stored) {
        const decoded = decodeStoredPresetState(stored, [])
        setPresets(decoded.presets)
        setActivePresetId(decoded.activePresetId)
      }
      setDesktopPersistenceReady(true)
    }).catch(() => {
      // Do not overwrite a potentially recoverable desktop file after a failed read.
    })
    return () => { active = false }
  }, [])

  React.useEffect(() => {
    if (presets.length && !presets.some((preset) => preset.id === activePresetId)) {
      setActivePresetId(presets[0].id)
    }
  }, [activePresetId, presets])

  const effectiveActivePresetId = presets.some((preset) => preset.id === activePresetId)
    ? activePresetId
    : presets[0]?.id ?? "workspace"

  React.useEffect(() => {
    if (!presets.length) return
    savePresets(presets)
    saveLocalActivePreset(effectiveActivePresetId)
  }, [effectiveActivePresetId, presets])

  React.useEffect(() => {
    if (!desktopAvailable.current || !desktopPersistenceReady || !presets.length) return
    void promptPresetStateAdapter.save({
      version: 1,
      activePresetId: effectiveActivePresetId,
      presets,
    }).catch(() => {
      // The current session and local fallback remain usable; a later state change retries the write.
    })
  }, [desktopPersistenceReady, effectiveActivePresetId, presets])

  return {
    activePresetId: effectiveActivePresetId,
    presets,
    setActivePresetId,
    setPresets,
  }
}
