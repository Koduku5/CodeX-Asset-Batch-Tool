import * as React from "react"

import type { WorkbenchDestination } from "@/features/workbench/workbench-command-center-types"
import type { FileSelectionRequest, ProjectFileSelectionRequest } from "@/lib/app-types"

type QuickImportOptions = {
  activeProjectId: string | null
  destinationButtonRefs: React.RefObject<Map<WorkbenchDestination, HTMLButtonElement>>
  openDestination: (destination: WorkbenchDestination) => void
  setDestination: React.Dispatch<React.SetStateAction<WorkbenchDestination>>
  setGenerationDockOpen: React.Dispatch<React.SetStateAction<boolean>>
  setStudioOpen: (open: boolean, tab?: string, returnFocusTarget?: HTMLElement | null) => void
}

export function useWorkbenchQuickImports({
  activeProjectId,
  destinationButtonRefs,
  openDestination,
  setDestination,
  setGenerationDockOpen,
  setStudioOpen,
}: QuickImportOptions) {
  const [presetImportRequest, setPresetImportRequest] = React.useState<FileSelectionRequest | null>(null)
  const [imageImportRequest, setImageImportRequest] = React.useState<ProjectFileSelectionRequest | null>(null)
  const requestSequence = React.useRef(0)
  const presetInputRef = React.useRef<HTMLInputElement>(null)
  const imageInputRef = React.useRef<HTMLInputElement>(null)

  React.useEffect(() => {
    setImageImportRequest((current) => current?.projectId === activeProjectId ? current : null)
  }, [activeProjectId])

  const handlePresetSelection = React.useCallback((event: React.ChangeEvent<HTMLInputElement>) => {
    const files = [...(event.currentTarget.files ?? [])]
    event.currentTarget.value = ""
    if (!files.length) return
    setGenerationDockOpen(false)
    setDestination("prompt")
    setStudioOpen(true, "derivation-presets", destinationButtonRefs.current.get("prompt") ?? null)
    setPresetImportRequest({ id: ++requestSequence.current, files })
  }, [destinationButtonRefs, setDestination, setGenerationDockOpen, setStudioOpen])

  const handleImageSelection = React.useCallback((event: React.ChangeEvent<HTMLInputElement>) => {
    const files = [...(event.currentTarget.files ?? [])]
    event.currentTarget.value = ""
    if (!files.length || !activeProjectId) return
    openDestination("gallery")
    setImageImportRequest({ id: ++requestSequence.current, files, projectId: activeProjectId })
  }, [activeProjectId, openDestination])

  const inputElements = <>
    <input ref={presetInputRef} type="file" accept=".json,application/json" multiple className="hidden" aria-label="选择要导入的预设文件" onChange={handlePresetSelection} />
    <input ref={imageInputRef} type="file" accept=".png,.jpg,.jpeg,.bmp,.webp,image/png,image/jpeg,image/bmp,image/webp" multiple className="hidden" aria-label="选择要导入的图片" onChange={handleImageSelection} />
  </>

  return {
    imageImportRequest,
    inputElements,
    onImageImportRequestHandled: (requestId: number) => setImageImportRequest((current) => current?.id === requestId ? null : current),
    onPresetImportRequestHandled: (requestId: number) => setPresetImportRequest((current) => current?.id === requestId ? null : current),
    openImageImportPicker: () => imageInputRef.current?.click(),
    openPresetImportPicker: () => presetInputRef.current?.click(),
    presetImportRequest,
  }
}
