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
