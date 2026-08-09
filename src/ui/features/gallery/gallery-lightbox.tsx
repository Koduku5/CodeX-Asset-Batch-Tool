import * as React from "react"
import {
  ChevronLeft,
  ChevronRight,
  ClipboardCopy,
  ImageOff,
  LoaderCircle,
  RefreshCw,
} from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Skeleton } from "@/components/ui/skeleton"
import {
  GALLERY_BACKEND_LABELS,
  GALLERY_INTEGRITY_LABELS,
  GALLERY_LINEAGE_LABELS,
  GALLERY_PROMPT_SOURCE_LABELS,
  GALLERY_REVIEW_LABELS,
} from "@/features/gallery/gallery-constants"
import type {
  GalleryAsset,
  GalleryImageDetail,
  GalleryNotify,
  GalleryVersion,
} from "@/features/gallery/gallery-types"
import { cn } from "@/lib/utils"

const formatDateTime = (value: string) => new Intl.DateTimeFormat("zh-CN", {
  dateStyle: "medium",
  timeStyle: "short",
}).format(new Date(value))

function VersionBadge({ version }: { version: GalleryVersion }) {
  const variant = version.reviewStatus === "pending"
    ? "warning"
    : version.reviewStatus === "current"
      ? "success"
      : "muted"
  return <Badge variant={variant}>{GALLERY_REVIEW_LABELS[version.reviewStatus]}</Badge>
}

function PromptPanel({
  version,
  detail,
  loading,
  error,
  load,
  notify,
}: {
  version: GalleryVersion
  detail: GalleryImageDetail | undefined
  loading: boolean
  error: string | undefined
  load: () => void
  notify: GalleryNotify
}) {
  const copy = async () => {
    if (!detail?.promptAvailable) return
    try {
      await navigator.clipboard.writeText(detail.prompt)
      notify("该版本的完整提示词已复制")
    } catch {
      notify("提示词复制失败", "error")
    }
  }

  return (
    <section className="space-y-2" aria-labelledby="gallery-prompt-heading">
      <div className="flex items-center justify-between gap-2">
        <div>
          <h3 id="gallery-prompt-heading" className="text-xs font-semibold">生成提示词</h3>
          <p className="mt-0.5 text-[10px] text-muted-foreground">
            {GALLERY_PROMPT_SOURCE_LABELS[version.promptSource]}
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={() => void copy()}
          disabled={!detail?.promptAvailable || loading}
        >
          <ClipboardCopy />一键复制
        </Button>
      </div>
      {!version.promptAvailable ? (
        <div className="rounded-lg border bg-muted/25 px-3 py-4 text-xs text-muted-foreground">
          这个历史版本没有可恢复的提示词。
        </div>
      ) : loading && !detail ? (
        <div className="space-y-2 rounded-lg border p-3" aria-label="正在读取完整提示词">
          <Skeleton className="h-3 w-full" />
          <Skeleton className="h-3 w-5/6" />
          <Skeleton className="h-3 w-2/3" />
        </div>
      ) : error ? (
        <div role="alert" className="rounded-lg border border-destructive/35 bg-destructive/8 p-3 text-xs">
          <p>{error}</p>
          <Button variant="outline" size="sm" className="mt-2" onClick={load}><RefreshCw />重试</Button>
        </div>
      ) : detail ? (
        <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-lg border bg-muted/20 p-3 font-sans text-[11px] leading-relaxed">
          {detail.prompt}
        </pre>
      ) : (
        <p className="rounded-lg border p-3 text-xs text-muted-foreground">正在准备提示词详情…</p>
      )}
    </section>
  )
}

export function GalleryLightbox({
  open,
  onOpenChange,
  asset,
  imageUrl,
  thumbnailUrl,
  hasMoreVersions,
  versionsLoading,
  versionError,
  loadMoreVersions,
  detailsByImageId,
  detailLoadingIds,
  detailErrors,
  loadImageDetail,
  onSetCurrent,
  updatingImageId,
  notify,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  asset: GalleryAsset | null
  imageUrl: (imageId: string) => string
  thumbnailUrl: (imageId: string) => string
  hasMoreVersions: boolean
  versionsLoading: boolean
  versionError: string
  loadMoreVersions: () => void | Promise<unknown>
  detailsByImageId: ReadonlyMap<string, GalleryImageDetail>
  detailLoadingIds: ReadonlySet<string>
  detailErrors: ReadonlyMap<string, string>
  loadImageDetail: (imageId: string) => Promise<GalleryImageDetail | null>
  onSetCurrent: (asset: GalleryAsset, imageId: string) => Promise<boolean>
  updatingImageId: string | null
  notify: GalleryNotify
}) {
  const [selectedImageId, setSelectedImageId] = React.useState<string | null>(null)
  const [imageFailed, setImageFailed] = React.useState(false)
  const versions = React.useMemo(
    () => [...(asset?.versions ?? [])].sort((left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt)),
    [asset?.versions],
  )
  const selectedIndex = Math.max(0, versions.findIndex((version) => version.imageId === selectedImageId))
  const selectedVersion = versions[selectedIndex] ?? null

  React.useEffect(() => {
    if (open && asset) setSelectedImageId(asset.currentImageId)
    else setSelectedImageId(null)
  }, [asset?.assetId, open])

  React.useEffect(() => {
    setImageFailed(false)
    if (selectedVersion) void loadImageDetail(selectedVersion.imageId)
  }, [loadImageDetail, selectedVersion?.imageId])

  const move = React.useCallback((offset: number) => {
    if (!versions.length) return
    const nextIndex = (selectedIndex + offset + versions.length) % versions.length
    setSelectedImageId(versions[nextIndex].imageId)
  }, [selectedIndex, versions])

  React.useEffect(() => {
    if (!open || versions.length < 2) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return
      if (event.target instanceof HTMLElement && event.target.closest("input, textarea, select")) return
      event.preventDefault()
      move(event.key === "ArrowLeft" ? -1 : 1)
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [move, open, versions.length])

  if (!asset || !selectedVersion) return null
  const detail = detailsByImageId.get(selectedVersion.imageId)
  const detailLoading = detailLoadingIds.has(selectedVersion.imageId)
  const detailError = detailErrors.get(selectedVersion.imageId)
  const hasIntegrityFailure = selectedVersion.integrityStatus !== "available"
  const hasLineageFailure = !["root", "ok"].includes(selectedVersion.lineageStatus)

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="grid h-[min(96dvh,64rem)] max-w-[min(98vw,96rem)] grid-rows-[auto_minmax(0,1fr)] gap-0 overflow-hidden p-0 sm:p-0">
        <DialogHeader className="border-b px-5 py-4 sm:px-6">
          <div className="flex flex-wrap items-center gap-2">
            <DialogTitle>{asset.assetName}</DialogTitle>
            <Badge variant="outline" className="font-mono">{asset.assetId}</Badge>
            <VersionBadge version={selectedVersion} />
            {hasIntegrityFailure && (
              <Badge variant="destructive">{GALLERY_INTEGRITY_LABELS[selectedVersion.integrityStatus]}</Badge>
            )}
            {hasLineageFailure && (
              <Badge variant="warning">{GALLERY_LINEAGE_LABELS[selectedVersion.lineageStatus]}</Badge>
            )}
          </div>
          <DialogDescription>
            已加载 {versions.length} / {asset.versionCount} 个版本 · {formatDateTime(selectedVersion.createdAt)}
          </DialogDescription>
        </DialogHeader>

        <div className="grid min-h-0 grid-rows-[minmax(16rem,55%)_minmax(0,45%)] overflow-hidden lg:grid-cols-[minmax(0,1fr)_23rem] lg:grid-rows-1">
          <section className="grid min-h-0 grid-rows-[minmax(0,1fr)_5.5rem] bg-neutral-950" aria-label="大图与版本时间线">
            <div className="relative grid min-h-0 place-items-center overflow-hidden p-4">
              {hasIntegrityFailure || imageFailed ? (
                <div className="text-center text-sm text-neutral-400">
                  <ImageOff className="mx-auto mb-2 size-10" />
                  {hasIntegrityFailure
                    ? GALLERY_INTEGRITY_LABELS[selectedVersion.integrityStatus]
                    : "图片读取失败"}
                </div>
              ) : (
                <img
                  key={selectedVersion.imageId}
                  src={imageUrl(selectedVersion.imageId)}
                  alt={`${asset.assetName}，所选版本`}
                  loading="eager"
                  decoding="async"
                  className="max-h-full max-w-full object-contain shadow-2xl"
                  onError={() => setImageFailed(true)}
                />
              )}
              {versions.length > 1 && (
                <>
                  <Button variant="secondary" size="icon" className="absolute left-3 rounded-full opacity-90" onClick={() => move(-1)} aria-label="查看上一个版本"><ChevronLeft /></Button>
                  <Button variant="secondary" size="icon" className="absolute right-3 rounded-full opacity-90" onClick={() => move(1)} aria-label="查看下一个版本"><ChevronRight /></Button>
                </>
              )}
            </div>
            <div className="overflow-x-auto border-t border-white/12 bg-black/70 px-3 py-2">
              <ol className="flex min-w-max items-center gap-2" aria-label="版本时间线">
                {versions.map((version) => (
                  <li key={version.imageId}>
                    <button
                      type="button"
                      aria-current={version.imageId === selectedVersion.imageId ? "true" : undefined}
                      onClick={() => setSelectedImageId(version.imageId)}
                      className={cn(
                        "relative h-16 w-20 overflow-hidden rounded-md border-2 border-transparent bg-neutral-900 transition-[border-color,opacity] hover:opacity-100 focus-visible:ring-2 focus-visible:ring-white",
                        version.imageId === selectedVersion.imageId ? "border-primary opacity-100" : "opacity-65",
                      )}
                    >
                      <img src={thumbnailUrl(version.imageId)} alt="图库版本缩略图" loading="lazy" decoding="async" className="size-full object-cover" />
                      {version.reviewStatus === "current" && (
                        <span className="absolute right-1 bottom-1 rounded bg-black/75 px-1 text-[9px] text-white">当前</span>
                      )}
                      {version.reviewStatus === "pending" && <span className="absolute top-1 left-1 size-2 rounded-full bg-warning" aria-label="待审核" />}
                      {(version.integrityStatus !== "available" || !["root", "ok"].includes(version.lineageStatus)) && (
                        <span className="absolute top-1 right-1 size-2 rounded-full bg-destructive" aria-label="版本完整性异常" />
                      )}
                    </button>
                  </li>
                ))}
                {(hasMoreVersions || versionsLoading) && (
                  <li className="grid h-16 w-24 place-items-center">
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={versionsLoading}
                      onClick={() => void loadMoreVersions()}
                    >
                      {versionsLoading && <LoaderCircle className="animate-spin" />}
                      加载更早版本
                    </Button>
                  </li>
                )}
              </ol>
              {versionError && <p role="alert" className="mt-1 text-[10px] text-red-300">{versionError}</p>}
            </div>
          </section>

          <ScrollArea className="min-h-0 border-t bg-background lg:border-t-0 lg:border-l">
            <div className="space-y-5 p-5">
              <section className="space-y-2 text-xs" aria-labelledby="gallery-version-info-heading">
                <h3 id="gallery-version-info-heading" className="font-semibold">版本信息</h3>
                <dl className="grid grid-cols-[5rem_minmax(0,1fr)] gap-x-2 gap-y-2 rounded-lg border bg-muted/15 p-3">
                  <dt className="text-muted-foreground">生成后端</dt><dd>{GALLERY_BACKEND_LABELS[selectedVersion.backend]}</dd>
                  <dt className="text-muted-foreground">生成时间</dt><dd>{formatDateTime(selectedVersion.createdAt)}</dd>
                  <dt className="text-muted-foreground">版本状态</dt><dd><VersionBadge version={selectedVersion} /></dd>
                  <dt className="text-muted-foreground">图片完整性</dt><dd>{GALLERY_INTEGRITY_LABELS[selectedVersion.integrityStatus]}</dd>
                  <dt className="text-muted-foreground">版本链</dt><dd>{GALLERY_LINEAGE_LABELS[selectedVersion.lineageStatus]}</dd>
                  <dt className="text-muted-foreground">图片编号</dt><dd className="break-all font-mono text-[10px]">{selectedVersion.imageId}</dd>
                </dl>
              </section>

              {detail?.revisionInstruction && (
                <section className="space-y-2" aria-labelledby="gallery-revision-instruction-heading">
                  <h3 id="gallery-revision-instruction-heading" className="text-xs font-semibold">本次返修意见</h3>
                  <p className="whitespace-pre-wrap rounded-lg border border-warning/25 bg-warning/8 p-3 text-[11px] leading-relaxed">
                    {detail.revisionInstruction}
                  </p>
                </section>
              )}

              <PromptPanel
                version={selectedVersion}
                detail={detail}
                loading={detailLoading}
                error={detailError}
                load={() => void loadImageDetail(selectedVersion.imageId)}
                notify={notify}
              />

              <Button
                className="w-full"
                onClick={() => void onSetCurrent(asset, selectedVersion.imageId)}
                disabled={selectedVersion.imageId === asset.currentImageId || updatingImageId !== null}
              >
                {updatingImageId === selectedVersion.imageId && <LoaderCircle className="animate-spin" />}
                {selectedVersion.imageId === asset.currentImageId ? "这是图库当前版本" : "设为当前版本"}
              </Button>
              <p className="text-[10px] leading-relaxed text-muted-foreground">
                此操作只改变图库的当前版本，不会替换正式输出文件。
              </p>
            </div>
          </ScrollArea>
        </div>
      </DialogContent>
    </Dialog>
  )
}
