import * as React from "react"

import { GalleryLauncher } from "@/features/gallery/gallery-launcher"
import type { GalleryState } from "@/features/gallery/gallery-types"
import {
  LazyPromptStudioDrawer,
  PromptStudioErrorBoundary,
  PromptStudioLoadingStage,
} from "@/features/prompt-studio/prompt-studio-loader"
import { galleryAdapter } from "@/features/workbench/workbench-adapters"
import type { WorkbenchDestination } from "@/features/workbench/workbench-command-center-types"
import type { FileSelectionRequest, Notify, ProjectFileSelectionRequest } from "@/lib/app-types"

export function WorkbenchDestinationSurfaces({
  activeProjectId,
  activeProjectName,
  seriesEnabled = false,
  projectBusy = false,
  destination,
  drawerMounted,
  drawerOpen,
  drawerTab,
  galleryOpen,
  galleryReturnFocusRef,
  notify,
  onGalleryStateChange,
  onGalleryStateInvalidated,
  onPromptClose,
  promptStudioClassName,
  setDestination,
  setDrawerTab,
  presetImportRequest,
  onPresetImportRequestHandled,
  imageImportRequest,
  onImageImportRequestHandled,
}: {
  activeProjectId: string | null
  activeProjectName: string | null
  seriesEnabled?: boolean
  projectBusy?: boolean
  destination: WorkbenchDestination
  drawerMounted: boolean
  drawerOpen: boolean
  drawerTab: string
  galleryOpen: boolean
  galleryReturnFocusRef: React.RefObject<HTMLButtonElement | null>
  notify: Notify
  onGalleryStateChange: (state: GalleryState | null) => void
  onGalleryStateInvalidated: () => void | Promise<unknown>
  onPromptClose: () => void
  promptStudioClassName: string
  setDestination: (destination: WorkbenchDestination) => void
  setDrawerTab: (tab: string) => void
  presetImportRequest: FileSelectionRequest | null
  onPresetImportRequestHandled: (requestId: number) => void
  imageImportRequest: ProjectFileSelectionRequest | null
  onImageImportRequestHandled: (requestId: number) => void
}) {
  return <>
    <GalleryLauncher
      adapter={galleryAdapter}
      projectId={activeProjectId}
      projectName={activeProjectName}
      seriesEnabled={seriesEnabled}
      projectBusy={projectBusy}
      notify={notify}
      open={galleryOpen}
      onOpenChange={(open) => {
        if (!open && galleryOpen) setDestination("monitor")
      }}
      initialSurface={destination === "trash" ? "trash" : "gallery"}
      returnFocusRef={galleryReturnFocusRef}
      showTrigger={false}
      onStateChange={onGalleryStateChange}
      onStateInvalidated={onGalleryStateInvalidated}
      presentation="workspace"
      imageImportRequest={imageImportRequest}
      onImageImportRequestHandled={onImageImportRequestHandled}
    />

    {destination === "prompt" && drawerMounted && (
      <PromptStudioErrorBoundary
        className={promptStudioClassName}
        embedded
        open={drawerOpen}
        onClose={onPromptClose}
        resetKey={`${activeProjectId ?? "none"}:${drawerOpen ? "open" : "closed"}`}
      >
        <React.Suspense fallback={<PromptStudioLoadingStage className={promptStudioClassName} embedded open={drawerOpen} />}>
          <LazyPromptStudioDrawer
            className={promptStudioClassName}
            open={drawerOpen}
            projectName={activeProjectName}
            tab={drawerTab}
            setTab={setDrawerTab}
            notify={notify}
            onClose={onPromptClose}
            embedded
            presetImportRequest={presetImportRequest}
            onPresetImportRequestHandled={onPresetImportRequestHandled}
          />
        </React.Suspense>
      </PromptStudioErrorBoundary>
    )}
  </>
}
