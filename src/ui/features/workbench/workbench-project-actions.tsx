import { FileOutput, FolderOpen, RefreshCw } from "lucide-react"

import { Button } from "@/components/ui/button"
import { GalleryLauncher } from "@/features/gallery/gallery-launcher"
import type { GalleryAdapterLike, GalleryNotify } from "@/features/gallery/gallery-types"
import { cn } from "@/lib/utils"

export function WorkbenchProjectActions({
  adapter,
  notify,
  openDirectory,
  projectId,
  projectName,
  projectsLoading,
  refreshProjects,
}: {
  adapter: GalleryAdapterLike
  notify: GalleryNotify
  openDirectory: (kind: "project" | "output") => void | Promise<void>
  projectId: string | null
  projectName: string | null
  projectsLoading: boolean
  refreshProjects: () => void | Promise<void>
}) {
  return (
    <div className="flex shrink-0 flex-wrap gap-2 sm:self-end" aria-label="当前项目目录操作">
      <GalleryLauncher
        adapter={adapter}
        projectId={projectId}
        projectName={projectName}
        notify={notify}
      />
      <Button
        variant="outline"
        size="sm"
        onClick={() => void openDirectory("project")}
        disabled={!projectId}
      >
        <FolderOpen />项目文件夹
      </Button>
      <Button
        variant="outline"
        size="sm"
        onClick={() => void openDirectory("output")}
        disabled={!projectId}
      >
        <FileOutput />输出文件夹
      </Button>
      <Button
        variant="ghost"
        size="icon-sm"
        onClick={() => void refreshProjects()}
        disabled={projectsLoading}
        aria-label="刷新项目"
      >
        <RefreshCw className={cn(projectsLoading && "animate-spin")} />
      </Button>
    </div>
  )
}
