import * as React from "react"
import { Images } from "lucide-react"

import { Button } from "@/components/ui/button"
import { GalleryDialog } from "@/features/gallery/gallery-dialog"
import { GalleryTrashDrawer } from "@/features/gallery/gallery-trash-drawer"
import type { GalleryAdapterLike, GalleryNotify, GalleryState } from "@/features/gallery/gallery-types"
import type { ProjectFileSelectionRequest } from "@/lib/app-types"
import { useGalleryRevisionBatches } from "@/features/gallery/use-gallery-revision-batches"

export function GalleryLauncher({
  adapter,
  projectId,
  projectName,
  notify,
  open: controlledOpen,
  onOpenChange,
  initialSurface = "gallery",
  returnFocusRef,
  showTrigger = true,
  onStateChange,
  onStateInvalidated,
  presentation = "dialog",
  imageImportRequest = null,
  onImageImportRequestHandled,
  seriesEnabled = false,
  projectBusy = false,
}: {
  adapter: GalleryAdapterLike
  projectId: string | null
  projectName: string | null
  notify: GalleryNotify
  open?: boolean
  onOpenChange?: (open: boolean) => void
  initialSurface?: "gallery" | "trash"
  returnFocusRef?: React.RefObject<HTMLButtonElement | null>
  showTrigger?: boolean
  onStateChange?: (state: GalleryState | null) => void
  onStateInvalidated?: () => void | Promise<unknown>
  presentation?: "dialog" | "workspace"
  imageImportRequest?: ProjectFileSelectionRequest | null
  onImageImportRequestHandled?: (requestId: number) => void
  seriesEnabled?: boolean
  projectBusy?: boolean
}) {
  const [internalOpen, setInternalOpen] = React.useState(false)
  const launcherRef = React.useRef<HTMLButtonElement>(null)
  const previousProjectIdRef = React.useRef(projectId)
  const open = controlledOpen ?? internalOpen
  const setOpen = React.useCallback((next: boolean) => {
    if (controlledOpen === undefined) setInternalOpen(next)
    onOpenChange?.(next)
  }, [controlledOpen, onOpenChange])
  const revisions = useGalleryRevisionBatches({ adapter, notify, open, projectId })

  React.useEffect(() => {
    if (previousProjectIdRef.current === projectId) return
    previousProjectIdRef.current = projectId
    setOpen(false)
  }, [projectId, setOpen])

  if (presentation === "workspace" && initialSurface === "trash") {
    return <GalleryTrashDrawer
      open={open}
      onOpenChange={setOpen}
      projectId={projectId}
      projectName={projectName}
      adapter={adapter}
      notify={notify}
      onChanged={() => onStateInvalidated?.()}
      returnFocusRef={returnFocusRef ?? launcherRef}
      presentation="workspace"
    />
  }

  return (
    <>
      {showTrigger && (
        <Button
          ref={launcherRef}
          variant="outline"
          size="sm"
          onClick={() => {
            void revisions.refresh()
            setOpen(true)
          }}
          disabled={!projectId}
        >
          <Images />图库
        </Button>
      )}
      <GalleryDialog
        open={open}
        onOpenChange={presentation === "workspace" ? () => {} : setOpen}
        onReturnToMonitor={presentation === "workspace" ? () => setOpen(false) : undefined}
        adapter={adapter}
        projectId={projectId}
        projectName={projectName}
        seriesEnabled={seriesEnabled}
        projectBusy={projectBusy}
        notify={notify}
        revisions={revisions}
        initialSurface={initialSurface}
        onStateChange={onStateChange}
        returnFocusRef={returnFocusRef ?? launcherRef}
        presentation={presentation}
        imageImportRequest={imageImportRequest}
        onImageImportRequestHandled={onImageImportRequestHandled}
      />
    </>
  )
}
