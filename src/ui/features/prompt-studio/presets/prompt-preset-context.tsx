import * as React from "react"

import type { RoutePreset } from "@/features/prompt-studio/presets/prompt-preset-model"

export type PromptPresetContextValue = {
  presets: RoutePreset[]
  setPresets: React.Dispatch<React.SetStateAction<RoutePreset[]>>
  activePresetId: string
  setActivePresetId: React.Dispatch<React.SetStateAction<string>>
  activePreset: RoutePreset | null
}

export const PromptPresetContext = React.createContext<PromptPresetContextValue | null>(null)

export function usePromptPresets() {
  const context = React.useContext(PromptPresetContext)
  if (!context) throw new Error("Prompt preset context is unavailable")
  return context
}
