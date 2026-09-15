import * as React from "react"
import { Check, RefreshCw, Sparkles, Trash2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog"
import { createGalleryRequestId } from "@/services/gallery-request-id.mjs"
import { createGalleryReadScope } from "@/services/gallery-read-lifecycle.mjs"
import type { GalleryAdapterLike, GalleryAssetType, GalleryNotify, GalleryRevisionHistoryItem } from "./gallery-types"

const versionLabel = (item: GalleryRevisionHistoryItem) => `${item.assetName}${item.purpose === "primary" ? "" : ` · ${item.purposeTitle ?? item.purpose}`} · ${item.revisionNumber ? `返修 ${item.revisionNumber}` : "原始版本"}`

export function GalleryRevisionReview({ projectId, adapter, notify, query, types, refreshToken, thumbnailUrl, onChanged, onRevise }: {
  projectId: string; adapter: Pick<GalleryAdapterLike, "deleteGalleryImages" | "listRevisionHistory" | "setCurrent">; notify: GalleryNotify
  query: string; types: readonly GalleryAssetType[]; refreshToken: unknown
  thumbnailUrl: (imageId: string) => string
  onChanged: (operation: "adopt" | "delete") => Promise<void>
  onRevise: (item: GalleryRevisionHistoryItem) => Promise<void>
}) {
  const [items, setItems] = React.useState<readonly GalleryRevisionHistoryItem[]>([])
  const [generation, setGeneration] = React.useState<string | null>(null)
  const [nextOffset, setNextOffset] = React.useState<number | null>(null)
  const [total, setTotal] = React.useState(0)
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState("")
  const [busy, setBusy] = React.useState<string | null>(null)
  const [deleting, setDeleting] = React.useState<GalleryRevisionHistoryItem | null>(null)
  const request = React.useRef(0)
  const [readScope] = React.useState(createGalleryReadScope)
  const itemsRef = React.useRef<readonly GalleryRevisionHistoryItem[]>([])
  itemsRef.current = items
  const generationRef = React.useRef<string | null>(null)
  generationRef.current = generation
  const typesKey = types.join(",")
  const load = React.useCallback(async (offset = 0) => {
    const id = ++request.current
    const expectedGeneration = offset > 0 ? generationRef.current : null
    if (offset > 0 && !expectedGeneration) return
    const read = readScope.start("history")
    setLoading(true); setError("")
    try {
      const page = await adapter.listRevisionHistory({
        projectId,
        query,
        types: typesKey ? typesKey.split(",") as GalleryAssetType[] : [],
        offset,
        expectedGeneration,
        signal: read.signal,
      })
      if (id !== request.current) return
      if (offset > 0 && page.items.some((item) => (
        itemsRef.current.some((existing) => existing.imageId === item.imageId)
      ))) throw new Error("返修历史分页返回了重复版本")
      setItems((old) => offset ? [...old, ...page.items] : page.items)
      generationRef.current = page.generation
      setGeneration(page.generation)
      setNextOffset(page.page.nextOffset); setTotal(page.page.total)
    } catch (cause) {
      if (id !== request.current) return
      if (offset > 0 && (cause as { code?: string })?.code === "GALLERY_REVISION_HISTORY_CHANGED") {
        generationRef.current = null
        setGeneration(null)
        setNextOffset(null)
        void load()
        return
      }
      setError(cause instanceof Error ? cause.message : "读取返修历史失败")
    } finally { read.finish(); if (id === request.current) setLoading(false) }
  }, [adapter, projectId, query, readScope, typesKey])
  React.useEffect(() => {
    setItems([])
    setGeneration(null)
    setNextOffset(null)
    void load()
    return () => { request.current += 1; readScope.cancelAll() }
  }, [load, refreshToken])
  const act = async (item: GalleryRevisionHistoryItem, operation: "adopt" | "delete" | "revise") => {
    if (busy) return
    setBusy(item.imageId)
    try {
      if (operation === "revise") { await onRevise(item); return }
      if (operation === "adopt") {
        await adapter.setCurrent({ projectId, imageId: item.imageId, requestId: createGalleryRequestId() })
        notify(`已采用 ${versionLabel(item)}`)
      } else {
        await adapter.deleteGalleryImages({ projectId, imageId: item.imageId, scope: "single" })
        notify("已将这一个版本移入回收站，后续返修仍保留")
      }
      await onChanged(operation)
      await load()
    } catch (cause) { notify(cause instanceof Error ? cause.message : "版本操作失败", "error") }
    finally { setBusy(null) }
  }
  return <section aria-label="返修审核" className="space-y-4">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div><h2 className="text-base font-semibold">返修审核 · {total} 个历史版本</h2><p className="mt-1 text-sm text-muted-foreground">采用后成为对应主图或补充图片的当前版本。未删除的图片保留在原资产历史中。</p></div>
      <Button variant="outline" size="sm" disabled={loading || !!busy} onClick={() => void load()}><RefreshCw />刷新结果</Button>
    </div>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {loading && !items.length && <p role="status">正在读取历史图片…</p>}
    {!loading && !error && !items.length && <p className="py-16 text-center text-muted-foreground">暂无历史版本。返修完成后会在这里显示。</p>}
    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
      {items.map((item) => {
        const usable = item.integrityStatus === "available" && ["root", "ok"].includes(item.lineageStatus)
        const label = versionLabel(item)
        return <article key={item.imageId} aria-label={label} className="min-w-0 overflow-hidden rounded-xl border bg-card">
          <img loading="lazy" decoding="async" src={thumbnailUrl(item.imageId)} alt={label} className="h-80 w-full bg-muted object-contain sm:h-96" />
          <div className="space-y-3 p-3">
            <div><h3 className="break-words text-sm font-semibold">{label}</h3><p className="text-xs text-muted-foreground">{item.assetId} · {new Date(item.createdAt).toLocaleString()}</p></div>
            {item.parentDeleted && <p className="text-xs text-muted-foreground">使用的前一版本已删除，此结果保留。</p>}
            {!usable && <p className="text-sm text-destructive">图片或来源记录异常，请检查后再采用或返修。</p>}
            <div className="flex flex-wrap gap-2">
              <Button size="sm" disabled={!!busy || !usable} onClick={() => void act(item, "adopt")}><Check />采用</Button>
              <Button variant="outline" size="sm" disabled={!!busy || !usable} onClick={() => void act(item, "revise")}><Sparkles />继续返修</Button>
              <Button variant="ghost" size="sm" disabled={!!busy} onClick={() => setDeleting(item)}><Trash2 />删除</Button>
            </div>
          </div>
        </article>
      })}
    </div>
    {nextOffset !== null && <Button variant="outline" disabled={loading || !!busy} onClick={() => void load(nextOffset)}>{loading ? "读取中…" : "加载更多历史版本"}</Button>}
    <AlertDialog open={!!deleting} onOpenChange={(open) => { if (!open) setDeleting(null) }}>
      <AlertDialogContent className="studio-control-theme studio-workspace-theme dark"><AlertDialogHeader><AlertDialogTitle>删除这一个版本？</AlertDialogTitle><AlertDialogDescription>将“{deleting && versionLabel(deleting)}”移入回收站，保留 7 天。这张图之后的返修结果、其他历史版本及当前图均保留。</AlertDialogDescription></AlertDialogHeader>
        <AlertDialogFooter><AlertDialogCancel>取消</AlertDialogCancel><AlertDialogAction onClick={() => { if (deleting) void act(deleting, "delete") }}>删除这个版本</AlertDialogAction></AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </section>
}
