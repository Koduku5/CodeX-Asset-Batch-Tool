import * as React from "react"
import { Images } from "lucide-react"

import { Button } from "@/components/ui/button"
import { GalleryDialog } from "@/features/gallery/gallery-dialog"
import type { GalleryAdapterLike, GalleryNotify } from "@/features/gallery/gallery-types"
import { useGalleryRevisionBatches } from "@/features/gallery/use-gallery-revision-batches"

export function GalleryLauncher({
  adapter,
  projectId,
  projectName,
  notify,
}: {
  adapter: GalleryAdapterLike
  projectId: string | null
  projectName: string | null
  notify: GalleryNotify
}) {
  const [open, setOpen] = React.useState(false)
  const launcherRef = React.useRef<HTMLButtonElement>(null)
  const revisions = useGalleryRevisionBatches({ adapter, notify, open, projectId })

  React.useEffect(() => setOpen(false), [projectId])

  return (
    <>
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
      <GalleryDialog
        open={open}
        onOpenChange={setOpen}
        adapter={adapter}
        projectId={projectId}
        projectName={projectName}
        notify={notify}
        revisions={revisions}
        returnFocusRef={launcherRef}
      />
    </>
  )
}
