import * as React from "react"
import type { WorkbenchDestination } from "./workbench-command-center-types"

export function useWorkbenchNavigation({ activeProjectId, closeStudio, setStudioOpen }: {
  activeProjectId: string | null
  closeStudio: () => void
  setStudioOpen: (open: boolean, tab?: string) => void
}) {
  const [destination, setDestination] = React.useState<WorkbenchDestination>("monitor")
  const [generationDockOpen, setGenerationDockOpen] = React.useState(false)
  const destinationButtonRefs = React.useRef(new Map<WorkbenchDestination, HTMLButtonElement>())
  const galleryReturnFocusRef = React.useRef<HTMLButtonElement>(null)
  const previousDestination = React.useRef(destination)

  React.useEffect(() => {
    const previous = previousDestination.current
    previousDestination.current = destination
    if (destination !== "monitor" || (previous !== "gallery" && previous !== "trash")) return
    const frame = requestAnimationFrame(() => destinationButtonRefs.current.get(previous)?.focus())
    return () => cancelAnimationFrame(frame)
  }, [destination])

  React.useEffect(() => {
    setDestination("monitor")
    setGenerationDockOpen(false)
    closeStudio()
  }, [activeProjectId, closeStudio])

  const closePromptStudio = React.useCallback(() => {
    closeStudio()
    setDestination("monitor")
  }, [closeStudio])

  const openDestination = React.useCallback((next: WorkbenchDestination) => {
    setGenerationDockOpen(false)
    setDestination(next)
    if (next === "prompt") {
      void setStudioOpen(true, "templates")
      return
    }
    closeStudio()
    if (next === "gallery" || next === "trash") {
      galleryReturnFocusRef.current = destinationButtonRefs.current.get(next) ?? null
    }
  }, [closeStudio, setStudioOpen])

  return {
    destination, setDestination, generationDockOpen, setGenerationDockOpen,
    destinationButtonRefs, galleryReturnFocusRef, closePromptStudio, openDestination,
  }
}
