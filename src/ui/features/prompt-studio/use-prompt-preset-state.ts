import * as React from "react"

import {
  decodeStoredPresetState,
  readActivePresetId,
  readStoredPresets,
  savePresets,
  validatePromptPresetPersistence,
} from "@/features/prompt-studio/prompt-preset-store"
import {
  ACTIVE_PRESET_STORAGE_KEY,
} from "@/features/workbench/workbench-constants"
import type {
  RoutePreset,
} from "@/features/workbench/workbench-types"
import {
  promptPresetStateAdapter,
} from "@/services/prompt-preset-state-adapter.mjs"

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

const errorMessage = (error: unknown, fallback: string) => error instanceof Error && error.message.trim()
  ? error.message
  : fallback

export function usePromptPresetState() {
  const [presets, setPresetsState] = React.useState<RoutePreset[]>(() => readStoredPresets([]))
  const [activePresetId, setActivePresetIdState] = React.useState(readActivePresetId)
  const [desktopPersistenceReady, setDesktopPersistenceReady] = React.useState(false)
  const desktopAvailable = React.useRef(promptPresetStateAdapter.isAvailable())
  const [loadAttempt, setLoadAttempt] = React.useState(0)
  const [saveAttempt, setSaveAttempt] = React.useState(0)
  const saveGeneration = React.useRef(0)
  const editGeneration = React.useRef(0)
  const [persistenceStatus, setPersistenceStatus] = React.useState<PromptPresetPersistenceStatus>(() => desktopAvailable.current
    ? { kind: "loading", message: "正在读取桌面预设状态" }
    : { kind: "saved", message: "当前使用浏览器本地存储" })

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
        const decoded = decodeStoredPresetState(stored, [])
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
    const validationError = validatePromptPresetPersistence(presets, effectiveActivePresetId)
    if (validationError) {
      setPersistenceStatus({ kind: "error", message: validationError })
      return
    }
    const generation = ++saveGeneration.current
    setPersistenceStatus({ kind: "saving", message: "正在保存预设" })
    void promptPresetStateAdapter.save({
      version: 1,
      activePresetId: effectiveActivePresetId,
      presets,
    }).then(() => {
      if (saveGeneration.current !== generation) return
      setPersistenceStatus({ kind: "saved", message: "预设已写入桌面状态文件" })
    }).catch((error) => {
      if (saveGeneration.current !== generation) return
      setPersistenceStatus({ kind: "error", message: `${errorMessage(error, "桌面预设保存失败")}。当前修改尚未写入磁盘。` })
    })
  }, [desktopPersistenceReady, effectiveActivePresetId, presets, saveAttempt])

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
