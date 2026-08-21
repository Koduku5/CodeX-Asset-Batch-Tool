import * as React from "react"
import {
  ImageIcon,
  Images,
  LoaderCircle,
  RefreshCw,
  Search,
  Sparkles,
  X,
} from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import {
  GALLERY_ASSET_TYPES,
} from "@/features/gallery/gallery-constants"
import { GalleryGrid, GalleryGridSkeleton } from "@/features/gallery/gallery-grid"
import { GalleryDerivationDrawer } from "@/features/gallery/gallery-derivation-drawer"
import { GalleryLightbox } from "@/features/gallery/gallery-lightbox"
import { GalleryRevisionDialog } from "@/features/gallery/gallery-revision-dialog"
import { GalleryToolRail } from "@/features/gallery/gallery-tool-rail"
import type {
  GalleryAdapterLike,
  GalleryNotify,
} from "@/features/gallery/gallery-types"
import { useGallery } from "@/features/gallery/use-gallery"
import { useGalleryRevisionBatches } from "@/features/gallery/use-gallery-revision-batches"
import { useGalleryPoolConfig } from "@/features/gallery/use-gallery-pool-config"
import { cn } from "@/lib/utils"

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

export function GalleryDialog({
  open,
  onOpenChange,
  adapter,
  projectId,
  projectName,
  notify,
  revisions,
  returnFocusRef,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  adapter: GalleryAdapterLike
  projectId: string | null
  projectName: string | null
  notify: GalleryNotify
  revisions: ReturnType<typeof useGalleryRevisionBatches>
  returnFocusRef?: React.RefObject<HTMLButtonElement | null>
}) {
  const gallery = useGallery({ adapter, notify, open, projectId })
  const pool = useGalleryPoolConfig({ adapter, notify, open, projectId })
  const [revisionOpen, setRevisionOpen] = React.useState(false)
  const [revisionTarget, setRevisionTarget] = React.useState<{
    asset: (typeof gallery.selectedAssets)[number]
    imageId: string
  } | null>(null)
  const [derivationOpen, setDerivationOpen] = React.useState(false)
  const derivationTriggerRef = React.useRef<HTMLButtonElement>(null)
  const selectedAssets = React.useMemo(
    () => gallery.selectedAssets,
    [gallery.selectedAssets],
  )
  const orderedSelectedImageIds = React.useMemo(
    () => selectedAssets.map((asset) => asset.currentImageId),
    [selectedAssets],
  )
  const selectedCharacterCount = React.useMemo(
    () => selectedAssets.filter((asset) => asset.assetType === "characters").length,
    [selectedAssets],
  )
  const visibleSelectedCount = React.useMemo(
    () => gallery.visibleAssets.reduce(
      (count, asset) => count + Number(gallery.selectedImageIds.has(asset.currentImageId)),
      0,
    ),
    [gallery.selectedImageIds, gallery.visibleAssets],
  )
  const allVisibleSelected = gallery.visibleAssets.length > 0
    && visibleSelectedCount === gallery.visibleAssets.length
  const imageUrl = React.useCallback(
    (imageId: string) => projectId ? adapter.imageUrl({ projectId, imageId }) : "",
    [adapter, projectId],
  )

  React.useEffect(() => {
    setRevisionOpen(false)
    setRevisionTarget(null)
    setDerivationOpen(false)
  }, [open, projectId])

  const setDerivationVisibility = React.useCallback((next: boolean) => {
    setDerivationOpen(next)
    if (!next) {
      window.requestAnimationFrame(() => derivationTriggerRef.current?.focus())
    }
  }, [])

  const terminalRevisionFingerprint = React.useMemo(
    () => revisions.batches
      .filter((batch) => batch.status === "review" || batch.status === "failed")
      .map((batch) => `${batch.batchId}:${batch.updatedAt}`)
      .join("|"),
    [revisions.batches],
  )
  const retryablePreparationBatch = revisions.batches.find((batch) => batch.canRetryPreparation) ?? null
  const manualHandoffBatch = revisions.batches.find((batch) => batch.reason === "manual_handoff") ?? null
  const activeGalleryWorkerBatch = revisions.batches.find((batch) => (
    batch.status === "active" && ["worker_active", "worker_recovery_required"].includes(batch.reason)
  )) ?? null
  const thumbnailUrl = React.useCallback(
    (imageId: string) => projectId ? adapter.thumbnailUrl({ projectId, imageId }) : "",
    [adapter, projectId],
  )
  const hasActiveFilters = Boolean(gallery.query)
    || gallery.enabledTypes.size !== GALLERY_ASSET_TYPES.length
  const previousTerminalFingerprint = React.useRef<string | null>(null)
  const observedConcurrency = revisions.batches.find((batch) => (
    batch.concurrency.configured === pool.config?.configured
  ))?.concurrency ?? pool.config

  React.useEffect(() => {
    if (!open) {
      previousTerminalFingerprint.current = null
      return
    }
    const previous = previousTerminalFingerprint.current
    previousTerminalFingerprint.current = terminalRevisionFingerprint
    if (previous !== null && previous !== terminalRevisionFingerprint) void gallery.refresh()
  }, [gallery, open, terminalRevisionFingerprint])

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent
          showCloseButton={!derivationOpen}
          onCloseAutoFocus={(event) => {
            if (!returnFocusRef?.current) return
            event.preventDefault()
            returnFocusRef.current.focus()
          }}
          onEscapeKeyDown={(event) => {
            if (!derivationOpen) return
            event.preventDefault()
            setDerivationVisibility(false)
          }}
          className="grid h-[calc(100dvh-1.5rem)] w-[calc(100vw-1.5rem)] max-w-none grid-rows-[auto_auto_minmax(0,1fr)_auto] gap-0 overflow-hidden p-0 sm:p-0"
        >
          <DialogHeader className={cn("border-b px-5 py-3 transition-[margin] sm:px-6", derivationOpen && "md:mr-[28rem]")}>
            <div className="flex flex-wrap items-center gap-2">
              <DialogTitle className="flex items-center gap-2"><Images className="size-5" />项目图库</DialogTitle>
              {projectName && <Badge variant="outline">{projectName}</Badge>}
              {gallery.state && <Badge variant="muted">{gallery.matchingAssetCount} 项资产</Badge>}
            </div>
            <DialogDescription className="sr-only">
              查看项目资产图片及其衍生版本。
            </DialogDescription>
          </DialogHeader>

          <div className={cn("flex flex-col gap-3 border-b bg-muted/10 px-5 py-3 transition-[margin] lg:flex-row lg:items-center lg:justify-between sm:px-6", derivationOpen && "md:mr-[28rem]")}>
            <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2">
              <fieldset className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2">
                <legend className="sr-only">按资产类型筛选</legend>
                {GALLERY_ASSET_TYPES.map(({ value, label }) => (
                  <div key={value} className="flex items-center gap-1.5">
                    <Checkbox
                      id={`gallery-filter-${value}`}
                      checked={gallery.enabledTypes.has(value)}
                      onCheckedChange={(checked) => gallery.toggleType(value, checked === true)}
                    />
                    <Label htmlFor={`gallery-filter-${value}`} className="text-xs font-normal">{label}</Label>
                  </div>
                ))}
              </fieldset>
              <div className="flex items-center gap-1.5 border-l pl-4">
                <Checkbox
                  id="gallery-select-visible"
                  checked={allVisibleSelected
                    ? true
                    : visibleSelectedCount > 0 ? "indeterminate" : false}
                  disabled={!gallery.visibleAssets.length}
                  onCheckedChange={(checked) => gallery.selectVisibleAssets(checked === true)}
                />
                <Label htmlFor="gallery-select-visible" className="text-xs font-medium">
                  全选已显示（{gallery.visibleAssets.length}）
                </Label>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <Label htmlFor="gallery-pool-concurrency" className="whitespace-nowrap text-xs text-muted-foreground">
                图库并发
              </Label>
              <Select
                value={pool.config ? String(pool.config.configured) : ""}
                onValueChange={(value) => void pool.update(Number(value))}
                disabled={!pool.config || pool.saving}
              >
                <SelectTrigger id="gallery-pool-concurrency" size="sm" className="w-20" aria-label="图库任务并发">
                  <SelectValue placeholder="3" />
                </SelectTrigger>
                <SelectContent>
                  {[1, 2, 3, 4].map((value) => <SelectItem key={value} value={String(value)}>{value} 路</SelectItem>)}
                </SelectContent>
              </Select>
              {observedConcurrency && observedConcurrency.effective < observedConcurrency.configured && (
                <Badge variant="outline">限流中 {observedConcurrency.effective}/{observedConcurrency.configured}</Badge>
              )}
              <div className="relative w-full min-w-0 sm:w-72">
                <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  value={gallery.query}
                  onChange={(event) => gallery.setQuery(event.target.value)}
                  className="pr-8 pl-8"
                  placeholder="搜索资产 ID 或名称"
                  aria-label="搜索资产 ID 或名称"
                />
                {gallery.query && (
                  <button type="button" className="absolute top-1/2 right-1.5 grid size-7 -translate-y-1/2 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground" onClick={() => gallery.setQuery("")} aria-label="清空搜索">
                    <X className="size-3.5" />
                  </button>
                )}
              </div>
              <Button variant="ghost" size="icon-sm" onClick={() => void gallery.refresh()} disabled={gallery.loading || gallery.refreshing || !projectId} aria-label="刷新图库">
                <RefreshCw className={cn((gallery.loading || gallery.refreshing) && "animate-spin")} />
              </Button>
            </div>
          </div>

          <main className={cn("min-h-0 overflow-y-auto p-4 transition-[margin] sm:p-5", derivationOpen && "md:mr-[28rem]")} aria-busy={gallery.loading || gallery.refreshing}>
            {retryablePreparationBatch && (
              <div role="alert" className="mb-4 flex items-center justify-between gap-3 rounded-lg border border-destructive/35 bg-destructive/8 px-4 py-3 text-xs">
                <span>
                  Prompt 重绘有 {retryablePreparationBatch.preparationFailed} 项准备失败；其他已准备项目不受影响。
                </span>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={revisions.dispatchingIds.has(retryablePreparationBatch.batchId)}
                  onClick={() => void revisions.retryBatch(retryablePreparationBatch)}
                >
                  <RefreshCw />重新准备失败项
                </Button>
              </div>
            )}
            {manualHandoffBatch && (
              <div role="alert" className="mb-4 flex items-center justify-between gap-3 rounded-lg border border-warning/35 bg-warning/8 px-4 py-3 text-xs">
                <span>
                  自动派发未完成，返修交接指令已复制。请在 Codex 新任务中粘贴；也可以重新尝试自动派发。
                </span>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={revisions.dispatchingIds.has(manualHandoffBatch.batchId)}
                  onClick={() => void revisions.retryBatch(manualHandoffBatch)}
                >
                  <RefreshCw />重新派发
                </Button>
              </div>
            )}
            {activeGalleryWorkerBatch && (
              <div role="alert" className="mb-4 flex items-center justify-between gap-3 rounded-lg border border-warning/35 bg-warning/8 px-4 py-3 text-xs">
                <span>
                  {activeGalleryWorkerBatch.reason === "worker_recovery_required"
                    ? "图库任务状态与 worker 不一致。若确认原会话已失败，可回收该 claim 并按原槽位重新派发。"
                    : "图库任务正在执行；只有确认对应 Codex 会话已经卡死或退出时，才回收该 claim。已发出的 ImageGen 请求无法中止。"}
                </span>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={revisions.dispatchingIds.has(activeGalleryWorkerBatch.batchId)}
                  onClick={() => void revisions.recoverBatch(activeGalleryWorkerBatch)}
                >
                  <RefreshCw />回收卡住会话
                </Button>
              </div>
            )}
            {gallery.error && gallery.state && (
              <div role="alert" className="mb-4 flex items-center justify-between gap-3 rounded-lg border border-destructive/35 bg-destructive/8 px-4 py-3 text-xs">
                <span>{gallery.error}</span>
                <Button variant="outline" size="sm" onClick={() => void gallery.refresh()}>重试</Button>
              </div>
            )}
            {gallery.loading && !gallery.state ? (
              <GalleryGridSkeleton />
            ) : gallery.error && !gallery.state ? (
              <div className="grid min-h-72 place-items-center text-center">
                <div><ImageIcon className="mx-auto size-10 text-destructive/70" /><p role="alert" className="mt-3 text-sm font-semibold">{gallery.error}</p><Button variant="outline" className="mt-4" onClick={() => void gallery.refresh()}><RefreshCw />重新读取</Button></div>
              </div>
            ) : !gallery.state?.assets.length && !hasActiveFilters ? (
              <div className="grid min-h-72 place-items-center text-center text-muted-foreground">
                <div><ImageIcon className="mx-auto size-12 opacity-55" /><p className="mt-3 text-sm font-semibold text-foreground">这个项目还没有图库图片</p><p className="mt-1 text-xs">完成资产出图后，结果会自动归入这里。</p></div>
              </div>
            ) : !gallery.visibleAssets.length ? (
              <div className="grid min-h-72 place-items-center text-center text-muted-foreground">
                <div><Search className="mx-auto size-10 opacity-55" /><p className="mt-3 text-sm font-semibold text-foreground">没有匹配的资产</p><p className="mt-1 text-xs">调整类型筛选或搜索关键词后重试。</p></div>
              </div>
            ) : (
              <GalleryGrid
                assets={gallery.visibleAssets}
                compact={derivationOpen}
                imageUrl={thumbnailUrl}
                selectedImageIds={gallery.selectedImageIds}
                onOpen={gallery.openLightbox}
                onToggleSelection={gallery.toggleSelection}
              />
            )}
            {gallery.hasMoreAssets && (
              <div className="mt-4 flex justify-center">
                <Button variant="outline" onClick={() => void gallery.loadMoreAssets()} disabled={gallery.loadingMore}>
                  {gallery.loadingMore && <LoaderCircle className="animate-spin" />}
                  加载更多（已显示 {gallery.visibleAssets.length} / {gallery.matchingAssetCount}）
                </Button>
              </div>
            )}
          </main>

          <footer className={cn("flex min-h-14 flex-wrap items-center justify-between gap-3 border-t bg-background px-5 py-3 transition-[margin] sm:px-6", derivationOpen && "md:mr-[28rem]")}>
            <div className="min-w-0 text-xs" aria-live="polite">
              {orderedSelectedImageIds.length ? (
                <span><strong>已选择 {orderedSelectedImageIds.length} 张</strong><span className="ml-2 text-muted-foreground">可批量返修，或把角色加入衍生生成</span></span>
              ) : (
                <span className="text-muted-foreground">勾选第一张后，按住 Shift 点击另一张可连续多选</span>
              )}
            </div>
            <div className="flex items-center gap-2">
              {orderedSelectedImageIds.length > 0 && <Button variant="ghost" size="sm" onClick={gallery.clearSelection}>清除选择</Button>}
              <Button variant="outline" onClick={() => {
                setRevisionTarget(null)
                setRevisionOpen(true)
              }} disabled={!orderedSelectedImageIds.length}>
                <Sparkles />返修所选{orderedSelectedImageIds.length ? `（${orderedSelectedImageIds.length}）` : ""}
              </Button>
            </div>
          </footer>

          <GalleryToolRail
            ref={derivationTriggerRef}
            open={derivationOpen}
            selectedCount={selectedCharacterCount}
            onOpen={() => setDerivationVisibility(true)}
          />
          <GalleryDerivationDrawer
            open={derivationOpen}
            onOpenChange={setDerivationVisibility}
            projectId={projectId}
            assets={selectedAssets}
            adapter={adapter}
            notify={notify}
            onCreated={async () => {
              gallery.clearSelection()
              await Promise.all([gallery.refresh(), revisions.refresh()])
            }}
          />
        </DialogContent>
      </Dialog>

      <GalleryLightbox
        open={open && Boolean(gallery.lightboxAsset)}
        onOpenChange={gallery.setLightboxOpen}
        asset={gallery.lightboxAsset}
        imageUrl={imageUrl}
        thumbnailUrl={thumbnailUrl}
        hasMoreVersions={gallery.hasMoreVersions}
        versionsLoading={gallery.lightboxVersionsLoading}
        versionError={gallery.lightboxVersionError}
        loadMoreVersions={gallery.loadMoreVersions}
        detailsByImageId={gallery.detailsByImageId}
        detailLoadingIds={gallery.detailLoadingIds}
        detailErrors={gallery.detailErrors}
        loadImageDetail={gallery.loadImageDetail}
        onSetCurrent={gallery.setCurrentVersion}
        updatingImageId={gallery.updatingImageId}
        onRevise={(asset, imageId) => {
          gallery.setLightboxOpen(false)
          setRevisionTarget({ asset, imageId })
          setRevisionOpen(true)
        }}
        notify={notify}
      />

      <GalleryRevisionDialog
        open={open && revisionOpen}
        onOpenChange={(next) => {
          setRevisionOpen(next)
          if (!next) setRevisionTarget(null)
        }}
        projectId={projectId}
        assets={revisionTarget ? [revisionTarget.asset] : selectedAssets}
        imageIds={revisionTarget ? [revisionTarget.imageId] : orderedSelectedImageIds}
        referenceAssets={gallery.state?.assets ?? []}
        thumbnailUrl={thumbnailUrl}
        adapter={adapter}
        notify={notify}
        onCreated={async () => {
          gallery.clearSelection()
          await Promise.all([gallery.refresh(), revisions.refresh()])
        }}
      />

    </>
  )
}
