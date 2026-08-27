import * as React from "react"

import { readLegacyTemplateDrafts } from "@/features/prompt-studio/templates/template-drafts.mjs"
import {
  decodeStoredPresetState,
  makeInitialPresets,
  validatePromptPresetPersistence,
  ACTIVE_PRESET_STORAGE_KEY,
  LEGACY_PRESET_STORAGE_KEY,
  PRESET_STORAGE_KEY,
  type RouteModule,
  type RoutePreset,
} from "@/features/prompt-studio/presets/prompt-preset-model"
import { nowIso } from "@/lib/value-utils"
import {
  promptPresetStateAdapter,
} from "@/services/prompt-preset-state-adapter.mjs"
import { createLatestPendingWrite } from "@/services/latest-pending-write.mjs"

export function readStoredPresets(registered: RouteModule[]): RoutePreset[] {
  const legacyTemplates = readLegacyTemplateDrafts()
  const initialPresets = () => makeInitialPresets(registered, legacyTemplates, nowIso())
  try {
    const raw = localStorage.getItem(PRESET_STORAGE_KEY) || localStorage.getItem(LEGACY_PRESET_STORAGE_KEY)
    if (!raw) return initialPresets()
    return decodeStoredPresetState(JSON.parse(raw), registered, legacyTemplates).presets
  } catch {
    return initialPresets()
  }
}

export function readActivePresetId() {
  try {
    return localStorage.getItem(ACTIVE_PRESET_STORAGE_KEY) || "workspace"
  } catch {
    return "workspace"
  }
}

export function savePresets(presets: RoutePreset[]) {
  try {
    localStorage.setItem(PRESET_STORAGE_KEY, JSON.stringify({ version: 3, presets }))
    return { saved: true as const }
  } catch (error) {
    return { saved: false as const, error }
  }
}

const saveLocalActivePreset = (activePresetId: string) => {
  try {
    localStorage.setItem(ACTIVE_PRESET_STORAGE_KEY, activePresetId)
    return true
  } catch {
    return false
  }
}

export type PromptPresetPersistenceStatus = {
  kind: "loading" | "dirty" | "saving" | "saved" | "error" | "recovery-error"
  message: string
}

type DesktopPresetSave = {
  generation: number
  state: {
    version: 1
    activePresetId: string
    presets: RoutePreset[]
  }
}

const errorMessage = (error: unknown, fallback: string) => error instanceof Error && error.message.trim()
  ? error.message
  : fallback

export function usePromptPresetSnapshot(active = true) {
  const [presets, setPresets] = React.useState<RoutePreset[]>(() => readStoredPresets([]))
  const [activePresetId, setActivePresetId] = React.useState(readActivePresetId)
  const desktopAvailable = React.useRef(promptPresetStateAdapter.isAvailable())
  const [loadAttempt, setLoadAttempt] = React.useState(0)
  const [persistenceStatus, setPersistenceStatus] = React.useState<PromptPresetPersistenceStatus>(() => desktopAvailable.current
    ? { kind: "loading", message: "正在读取当前预设" }
    : { kind: "saved", message: "已读取浏览器本地预设" })

  React.useLayoutEffect(() => {
    if (!active) return
    if (!desktopAvailable.current) {
      setPresets(readStoredPresets([]))
      setActivePresetId(readActivePresetId())
      setPersistenceStatus({ kind: "saved", message: "已读取浏览器本地预设" })
      return
    }
    let mounted = true
    setPersistenceStatus({ kind: "loading", message: "正在读取当前预设" })
    void promptPresetStateAdapter.load().then((stored) => {
      if (!mounted) return
      if (stored) {
        const decoded = decodeStoredPresetState(stored, [], readLegacyTemplateDrafts())
        setPresets(decoded.presets)
        setActivePresetId(decoded.activePresetId)
      }
      setPersistenceStatus({ kind: "saved", message: "已读取当前预设" })
    }).catch((error) => {
      if (!mounted) return
      setPersistenceStatus({
        kind: "error",
        message: `${errorMessage(error, "当前预设读取失败")}。配置出图设置不会写回预设。`,
      })
    })
    return () => { mounted = false }
  }, [active, loadAttempt])

  const effectiveActivePresetId = presets.some((preset) => preset.id === activePresetId)
    ? activePresetId
    : presets[0]?.id ?? "workspace"
  const activePreset = presets.find((preset) => preset.id === effectiveActivePresetId) ?? presets[0] ?? null

  return {
    activePreset,
    persistenceStatus,
    retryPersistence: () => setLoadAttempt((value) => value + 1),
  }
}

export function usePromptPresetState() {
  const [presets, setPresetsState] = React.useState<RoutePreset[]>(() => readStoredPresets([]))
  const [activePresetId, setActivePresetIdState] = React.useState(readActivePresetId)
  const [desktopPersistenceReady, setDesktopPersistenceReady] = React.useState(false)
  const desktopAvailable = React.useRef(promptPresetStateAdapter.isAvailable())
  const [loadAttempt, setLoadAttempt] = React.useState(0)
  const [saveAttempt, setSaveAttempt] = React.useState(0)
  const saveGeneration = React.useRef(0)
  const editGeneration = React.useRef(0)
  const mounted = React.useRef(true)
  const desktopSaveCoordinator = React.useRef<{
    enqueue: (save: DesktopPresetSave) => void
    hasPending: () => boolean
  } | null>(null)
  const [persistenceStatus, setPersistenceStatus] = React.useState<PromptPresetPersistenceStatus>(() => desktopAvailable.current
    ? { kind: "loading", message: "正在读取桌面预设状态" }
    : { kind: "saved", message: "当前使用浏览器本地存储" })

  React.useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  if (!desktopSaveCoordinator.current) {
    desktopSaveCoordinator.current = createLatestPendingWrite(async (current: DesktopPresetSave) => {
      try {
        await promptPresetStateAdapter.save(current.state)
        if (mounted.current
          && current.generation === saveGeneration.current
          && !desktopSaveCoordinator.current?.hasPending()) {
          setPersistenceStatus({ kind: "saved", message: "预设已写入桌面状态文件" })
        }
      } catch (error) {
        if (mounted.current
          && current.generation === saveGeneration.current
          && !desktopSaveCoordinator.current?.hasPending()) {
          setPersistenceStatus({ kind: "error", message: `${errorMessage(error, "桌面预设保存失败")}。当前修改尚未写入磁盘。` })
        }
      }
    })
  }
  const enqueueDesktopSave = React.useCallback((save: DesktopPresetSave) => {
    desktopSaveCoordinator.current?.enqueue(save)
  }, [])

  React.useEffect(() => {
    if (!desktopAvailable.current) return
    let active = true
    const requestedEditGeneration = editGeneration.current
    setDesktopPersistenceReady(false)
    setPersistenceStatus({ kind: "loading", message: "正在读取桌面预设状态" })
    void promptPresetStateAdapter.load().then((stored) => {
      if (!active) return
      const editedWhileLoading = editGeneration.current !== requestedEditGeneration
      if (stored && !editedWhileLoading) {
        const decoded = decodeStoredPresetState(stored, [], readLegacyTemplateDrafts())
        setPresetsState(decoded.presets)
        setActivePresetIdState(decoded.activePresetId)
      }
      setDesktopPersistenceReady(true)
      setPersistenceStatus({
        kind: "dirty",
        message: editedWhileLoading
          ? "读取期间检测到本地编辑，已保留当前内容并准备写入磁盘"
          : stored ? "预设已读取，正在校验磁盘状态" : "正在创建桌面预设状态",
      })
    }).catch((error) => {
      if (!active) return
      setDesktopPersistenceReady(false)
      setPersistenceStatus({
        kind: "recovery-error",
        message: `${errorMessage(error, "桌面预设状态无法读取")}。为避免覆盖可恢复文件，自动保存已暂停。`,
      })
    })
    return () => { active = false }
  }, [loadAttempt])

  React.useEffect(() => {
    if (presets.length && !presets.some((preset) => preset.id === activePresetId)) {
      setActivePresetIdState(presets[0].id)
    }
  }, [activePresetId, presets])

  const setPresets = React.useCallback<React.Dispatch<React.SetStateAction<RoutePreset[]>>>((next) => {
    editGeneration.current += 1
    setPresetsState(next)
  }, [])

  const setActivePresetId = React.useCallback<React.Dispatch<React.SetStateAction<string>>>((next) => {
    editGeneration.current += 1
    setActivePresetIdState(next)
  }, [])

  const effectiveActivePresetId = presets.some((preset) => preset.id === activePresetId)
    ? activePresetId
    : presets[0]?.id ?? "workspace"

  React.useEffect(() => {
    if (!presets.length) return
    const localPresets = savePresets(presets)
    const localActivePreset = saveLocalActivePreset(effectiveActivePresetId)
    if (!desktopAvailable.current) {
      setPersistenceStatus(localPresets.saved && localActivePreset
        ? { kind: "saved", message: "预设已保存到浏览器本地存储" }
        : { kind: "error", message: "浏览器本地存储写入失败，当前修改尚未持久化" })
      return
    }
    if (!desktopPersistenceReady) return
    const generation = ++saveGeneration.current
    const validationError = validatePromptPresetPersistence(presets, effectiveActivePresetId)
    if (validationError) {
      setPersistenceStatus({ kind: "error", message: validationError })
      return
    }
    setPersistenceStatus({ kind: "saving", message: "正在保存预设" })
    enqueueDesktopSave({
      generation,
      state: {
        version: 1,
        activePresetId: effectiveActivePresetId,
        presets,
      },
    })
  }, [desktopPersistenceReady, effectiveActivePresetId, enqueueDesktopSave, presets, saveAttempt])

  const retryPersistence = React.useCallback(() => {
    if (persistenceStatus.kind === "recovery-error") setLoadAttempt((value) => value + 1)
    else setSaveAttempt((value) => value + 1)
  }, [persistenceStatus.kind])

  const recoverPersistenceWithCurrentState = React.useCallback(() => {
    if (!desktopAvailable.current) return
    setDesktopPersistenceReady(true)
    setPersistenceStatus({ kind: "dirty", message: "已确认使用当前会话状态恢复，正在写入磁盘" })
    setSaveAttempt((value) => value + 1)
  }, [])

  return {
    activePresetId: effectiveActivePresetId,
    presets,
    setActivePresetId,
    setPresets,
    persistenceStatus,
    recoverPersistenceWithCurrentState,
    retryPersistence,
  }
}
