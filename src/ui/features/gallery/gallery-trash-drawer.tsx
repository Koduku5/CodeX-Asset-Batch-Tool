import * as React from "react"
import { LoaderCircle, RotateCcw, Trash2, X } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog"
import { GALLERY_ASSET_LABELS } from "@/features/gallery/gallery-constants"
import type {
  GalleryAdapterLike,
  GalleryNotify,
  GalleryTrashEntry,
} from "@/features/gallery/gallery-types"
import { safeMessage } from "@/lib/error-message"
import { createGalleryReadScope } from "@/services/gallery-read-lifecycle.mjs"

const remainingLabel = (purgeAt: string) => {
  const hours = Math.max(0, Math.ceil((Date.parse(purgeAt) - Date.now()) / 3_600_000))
  if (hours >= 24) return `剩余 ${Math.ceil(hours / 24)} 天`
  return `剩余 ${hours} 小时`
}

export function GalleryTrashDrawer({
  open,
  onOpenChange,
  projectId,
  projectName = null,
  adapter,
  notify,
  onChanged,
  returnFocusRef,
  presentation = "dialog",
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  projectId: string | null
  projectName?: string | null
  adapter: Pick<GalleryAdapterLike, "listTrash" | "permanentlyDeleteTrash" | "restoreTrash" | "trashImageUrl">
  notify: GalleryNotify
  onChanged: () => void | Promise<unknown>
  returnFocusRef?: React.RefObject<HTMLButtonElement | null>
  presentation?: "dialog" | "workspace"
}) {
  const workspace = presentation === "workspace"
  const [entries, setEntries] = React.useState<readonly GalleryTrashEntry[]>([])
  const [selected, setSelected] = React.useState<ReadonlySet<string>>(new Set())
  const [loading, setLoading] = React.useState(false)
  const [busyIds, setBusyIds] = React.useState<ReadonlySet<string>>(new Set())
  const requestVersion = React.useRef(0)
  const [readScope] = React.useState(createGalleryReadScope)
  const activeProjectId = React.useRef(projectId)
  activeProjectId.current = projectId
  const activeOpen = React.useRef(open)
  activeOpen.current = open

  const load = React.useCallback(async () => {
    if (!open || !projectId) return
    const request = ++requestVersion.current
    const requestProjectId = projectId
    const read = readScope.start("trash")
    setLoading(true)
    try {
      const result = await adapter.listTrash({ projectId, signal: read.signal })
      if (request !== requestVersion.current || !activeOpen.current
        || activeProjectId.current !== requestProjectId) return
      setEntries(result.entries)
      setSelected((current) => new Set([...current].filter((id) => (
        result.entries.some((entry) => entry.deletionId === id)
      ))))
    } catch (error) {
      if (request === requestVersion.current && activeOpen.current
        && activeProjectId.current === requestProjectId) {
        notify(safeMessage(error, "读取回收站失败"), "error")
      }
    } finally {
      read.finish()
      if (request === requestVersion.current && activeOpen.current
        && activeProjectId.current === requestProjectId) {
        setLoading(false)
      }
    }
  }, [adapter, notify, open, projectId, readScope])

  React.useEffect(() => { void load() }, [load])
  React.useLayoutEffect(() => {
    if (!open) {
      requestVersion.current += 1
      readScope.cancelAll()
      setSelected(new Set())
      setEntries([])
      setLoading(false)
    }
  }, [open, projectId, readScope])

  const mutate = async (targets: readonly GalleryTrashEntry[], action: "restore" | "purge") => {
    if (!projectId || !targets.length) return
    if (action === "purge" && !window.confirm(`将立即永久删除 ${targets.length} 项回收内容，且无法恢复。确定继续吗？`)) return
    setBusyIds((current) => new Set([...current, ...targets.map((entry) => entry.deletionId)]))
    let succeeded = 0
    for (const entry of targets) {
      try {
        if (action === "restore") {
          await adapter.restoreTrash({ projectId, deletionId: entry.deletionId })
        } else {
          await adapter.permanentlyDeleteTrash({ projectId, deletionId: entry.deletionId })
        }
        succeeded += 1
      } catch (error) {
        notify(safeMessage(error, action === "restore" ? "恢复失败" : "永久删除失败"), "error")
      }
    }
    setBusyIds(new Set())
    setSelected(new Set())
    if (succeeded) {
      notify(action === "restore" ? `已恢复 ${succeeded} 项图片` : `已永久删除 ${succeeded} 项图片`)
      await Promise.all([load(), onChanged()])
    }
  }

  const selectedEntries = entries.filter((entry) => selected.has(entry.deletionId))

  const contents = <>
        <header className="flex items-center justify-between border-b px-5 py-4">
          <div className="min-w-0">
            {projectName && <p className="mb-1 truncate text-xs text-muted-foreground">{projectName}</p>}
            {workspace ? <h2 className="truncate text-base font-semibold">项目图库回收站</h2> : <DialogTitle className="truncate text-base">项目图库回收站</DialogTitle>}
            {workspace ? <p className="mt-0.5 text-xs text-muted-foreground">删除内容保留 7 天，只显示当前项目。</p> : <DialogDescription className="mt-0.5 text-xs">删除内容保留 7 天，只显示当前项目。</DialogDescription>}
          </div>
          {!workspace && <DialogClose asChild><Button variant="ghost" size="icon-sm" aria-label="关闭回收站"><X /></Button></DialogClose>}
        </header>
        <div className="flex flex-col items-stretch justify-between gap-2 border-b px-4 py-2 sm:flex-row sm:items-center">
          <label className="flex items-center gap-2 text-xs">
            <Checkbox
              checked={entries.length > 0 && selected.size === entries.length
                ? true
                : selected.size > 0 ? "indeterminate" : false}
              onCheckedChange={(checked) => setSelected(checked === true
                ? new Set(entries.map((entry) => entry.deletionId))
                : new Set())}
            />
            全选（{entries.length}）
          </label>
          <div className="flex flex-wrap gap-2 sm:justify-end">
            <Button size="sm" variant="outline" disabled={!selectedEntries.length || busyIds.size > 0} onClick={() => void mutate(selectedEntries, "restore")}><RotateCcw />批量恢复</Button>
            <Button size="sm" variant="destructive" disabled={!selectedEntries.length || busyIds.size > 0} onClick={() => void mutate(selectedEntries, "purge")}><Trash2 />永久删除</Button>
          </div>
        </div>
        <div className="overflow-y-auto p-4">
          {loading && !entries.length ? (
            <div className="grid min-h-48 place-items-center"><LoaderCircle className="animate-spin" /></div>
          ) : !entries.length ? (
            <div className="grid min-h-48 place-items-center text-center text-sm text-muted-foreground"><div><Trash2 className="mx-auto mb-2 size-9 opacity-50" />回收站为空</div></div>
          ) : (
            <div className="space-y-3">
              {entries.map((entry) => {
                const busy = busyIds.has(entry.deletionId)
                return (
                  <article key={entry.deletionId} className="grid grid-cols-[5rem_minmax(0,1fr)] gap-3 rounded-lg border p-3">
                    <div className="relative h-20 overflow-hidden rounded-md bg-muted">
                      {entry.previewImageId && (
                        <img src={adapter.trashImageUrl({ projectId: projectId!, deletionId: entry.deletionId, imageId: entry.previewImageId })} alt="已删除图片预览" className="size-full object-cover" />
                      )}
                      <Checkbox className="absolute top-1 left-1 bg-background" checked={selected.has(entry.deletionId)} onCheckedChange={(checked) => setSelected((current) => {
                        const next = new Set(current)
                        if (checked === true) next.add(entry.deletionId)
                        else next.delete(entry.deletionId)
                        return next
                      })} />
                    </div>
                    <div className="min-w-0 space-y-2">
                      <div>
                        <p className="truncate text-sm font-semibold">{entry.assetName}</p>
                        <p className="truncate font-mono text-[10px] text-muted-foreground">{entry.assetId}</p>
                      </div>
                      <div className="flex flex-wrap gap-1">
                        <Badge variant="outline">{GALLERY_ASSET_LABELS[entry.assetType]}</Badge>
                        <Badge variant="muted">{entry.versionCount} 个版本</Badge>
                        <Badge variant="warning">{remainingLabel(entry.purgeAt)}</Badge>
                      </div>
                      <div className="flex flex-wrap gap-2">
                        <Button size="sm" variant="outline" disabled={busy || !entry.canRestore} onClick={() => void mutate([entry], "restore")}>{busy && <LoaderCircle className="animate-spin" />}恢复</Button>
                        <Button size="sm" variant="ghost" className="text-destructive" disabled={busy} onClick={() => void mutate([entry], "purge")}>永久删除</Button>
                      </div>
                    </div>
                  </article>
                )
              })}
            </div>
          )}
        </div>
  </>

  if (workspace) {
    if (!open) return null
    return <section className="command-destination-surface grid h-full w-full grid-rows-[auto_auto_minmax(0,1fr)] gap-0 overflow-hidden" aria-label="项目图库回收站">{contents}</section>
  }

  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent
      showCloseButton={false}
      onCloseAutoFocus={(event) => {
        if (!returnFocusRef?.current) return
        event.preventDefault()
        returnFocusRef.current.focus()
      }}
      className="!top-0 !right-0 !bottom-auto !left-auto z-[80] grid h-dvh max-h-dvh w-[min(94vw,30rem)] max-w-none !translate-x-0 !translate-y-0 grid-rows-[auto_auto_minmax(0,1fr)] gap-0 overflow-hidden rounded-none border-y-0 border-r-0 p-0 sm:p-0"
    >{contents}</DialogContent>
  </Dialog>
}
