import * as React from "react"
import { PendingAssetDialog } from "@/features/pending-assets/pending-asset-dialog"
import { PendingAssetBanner } from "./pending-asset-banner"

export function useWorkbenchPendingAssets({
  activeProjectId, activeTaskId, drawerOpen, count, ready, projectAvailable,
  projectBusy, monitoredProjectBusy, showWorkspace, refreshProject, refreshAssets, notify,
}: {
  activeProjectId: string | null
  activeTaskId: unknown
  drawerOpen: boolean
  count: number
  ready: boolean
  projectAvailable: boolean
  projectBusy: boolean
  monitoredProjectBusy: boolean
  showWorkspace: boolean
  refreshProject: () => void | Promise<unknown>
  refreshAssets: () => void | Promise<unknown>
  notify: React.ComponentProps<typeof PendingAssetDialog>["notify"]
}) {
  const [open, setOpen] = React.useState(false)
  const promptedProjects = React.useRef(new Set<string>())

  React.useEffect(() => { setOpen(false) }, [activeTaskId])
  React.useEffect(() => {
    if (!activeProjectId || drawerOpen) return
    if (count === 0) {
      promptedProjects.current.delete(activeProjectId)
      return
    }
    if (!ready || monitoredProjectBusy || promptedProjects.current.has(activeProjectId)) return
    promptedProjects.current.add(activeProjectId)
    setOpen(true)
  }, [activeProjectId, drawerOpen, monitoredProjectBusy, count, ready])

  return {
    banner: <PendingAssetBanner count={count} projectAvailable={projectAvailable} open={() => setOpen(true)} />,
    dialog: <PendingAssetDialog
      open={showWorkspace && open}
      onOpenChange={setOpen}
      projectId={activeProjectId}
      projectBusy={projectBusy}
      onCommitted={() => {
        void refreshProject()
        void refreshAssets()
      }}
      notify={notify}
    />,
  }
}
