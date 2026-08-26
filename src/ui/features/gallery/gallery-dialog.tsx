import * as React from "react"
import {
  ImageIcon,
  ImagePlus,
  Images,
  LoaderCircle,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  X,
} from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  GALLERY_ASSET_TYPES,
} from "@/features/gallery/gallery-constants"
import { GalleryGrid, GalleryGridSkeleton } from "@/features/gallery/gallery-grid"
import { GalleryDerivationDrawer } from "@/features/gallery/gallery-derivation-drawer"
import { GalleryLightbox } from "@/features/gallery/gallery-lightbox"
import { GalleryImportDialog } from "@/features/gallery/gallery-import-dialog"
import { GalleryTrashDrawer } from "@/features/gallery/gallery-trash-drawer"
import { GalleryBindingDialog } from "@/features/gallery/gallery-binding-dialog"
import { GalleryRevisionDialog } from "@/features/gallery/gallery-revision-dialog"
import { GalleryToolRail } from "@/features/gallery/gallery-tool-rail"
import { GalleryToolbar } from "@/features/gallery/gallery-toolbar"
import type {
  GalleryAdapterLike,
  GalleryAsset,
  GalleryNotify,
} from "@/features/gallery/gallery-types"
import { useGallery } from "@/features/gallery/use-gallery"
import { useGalleryRevisionBatches } from "@/features/gallery/use-gallery-revision-batches"
import { useGalleryPoolConfig } from "@/features/gallery/use-gallery-pool-config"
import { cn } from "@/lib/utils"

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
  const [importOpen, setImportOpen] = React.useState(false)
  const [importBoundAsset, setImportBoundAsset] = React.useState<GalleryAsset | null>(null)
  const [trashOpen, setTrashOpen] = React.useState(false)
  const [trashCount, setTrashCount] = React.useState(0)
  const [deleting, setDeleting] = React.useState(false)
  const [bindingOpen, setBindingOpen] = React.useState(false)
  const [pendingDerivationImageIds, setPendingDerivationImageIds] = React.useState<readonly string[]>([])
  const [bindingRequest, setBindingRequest] = React.useState<
    | { externalAssetId: string; targetAsset: null }
    | { externalAssetId: null; targetAsset: GalleryAsset }
    | null
  >(null)
  const derivationTriggerRef = React.useRef<HTMLButtonElement>(null)
  const trashTriggerRef = React.useRef<HTMLButtonElement>(null)
  const selectedAssets = React.useMemo(
    () => gallery.selectedAssets,
    [gallery.selectedAssets],
  )
  const orderedSelectedImageIds = React.useMemo(
    () => selectedAssets.map((asset) => asset.currentImageId),
    [selectedAssets],
  )
  const selectedCharacterCount = React.useMemo(
    () => selectedAssets.filter((asset) => (
      asset.assetType === "characters" || asset.assetType === "external"
    )).length,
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
    setImportOpen(false)
    setImportBoundAsset(null)
    setTrashOpen(false)
    setBindingOpen(false)
    setBindingRequest(null)
    setPendingDerivationImageIds([])
  }, [open, projectId])

  const refreshTrashCount = React.useCallback(async () => {
    if (!open || !projectId) return
    try {
      const result = await adapter.listTrash({ projectId })
      setTrashCount(result.entries.length)
    } catch {
      // The main gallery remains usable if the optional trash summary is temporarily unavailable.
    }
  }, [adapter, open, projectId])

  React.useEffect(() => { void refreshTrashCount() }, [refreshTrashCount])

  const deleteImages = React.useCallback(async (
    asset: GalleryAsset,
    imageId: string,
    scope: "branch" | "asset",
  ) => {
    if (!projectId || deleting) return
    const selected = asset.versions.find((version) => version.imageId === imageId)
    const descendants = new Set([imageId])
    let changed = true
    while (changed) {
      changed = false
      for (const version of asset.versions) {
        if (version.parentImageId && descendants.has(version.parentImageId)
          && !descendants.has(version.imageId)) {
          descendants.add(version.imageId)
          changed = true
        }
      }
    }
    const description = scope === "asset"
      ? `将“${asset.assetName}”的 ${asset.versionCount} 张图库图片全部移入回收站。资产表条目不会删除。`
      : `将所选版本和当前已知的 ${Math.max(0, descendants.size - 1)} 个衍生后代移入回收站。`
    if (!window.confirm(`${description}\n\n删除内容保留 7 天，可在项目图库回收站恢复。`)) return
    setDeleting(true)
    try {
      const result = await adapter.deleteGalleryImages({ projectId, imageId, scope }) as { deletedCount?: number }
      gallery.setLightboxOpen(false)
      notify(`已将 ${result.deletedCount ?? (scope === "asset" ? asset.versionCount : descendants.size)} 张图片移入回收站，将在 7 天后永久清理`)
      await Promise.all([gallery.refresh(), refreshTrashCount()])
      if (selected?.reviewStatus === "current") setTrashOpen(true)
    } catch (error) {
      notify(error instanceof Error ? error.message : "删除图库图片失败", "error")
    } finally {
      setDeleting(false)
    }
  }, [adapter, deleting, gallery, notify, projectId, refreshTrashCount])

  const setDerivationVisibility = React.useCallback((next: boolean) => {
    setDerivationOpen(next)
    if (!next) {
      window.requestAnimationFrame(() => derivationTriggerRef.current?.focus())
    }
  }, [])

  React.useEffect(() => {
    if (!pendingDerivationImageIds.length) return
    const availableImageIds = new Set(selectedAssets.map((asset) => asset.currentImageId))
    if (!pendingDerivationImageIds.some((imageId) => availableImageIds.has(imageId))) return
    setPendingDerivationImageIds([])
    setDerivationVisibility(true)
  }, [pendingDerivationImageIds, selectedAssets, setDerivationVisibility])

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
  const galleryRecoveryBatch = revisions.batches.find((batch) => (
    ["pending", "recovering", "retry_wait", "blocked"].includes(batch.recovery.state)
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
          showCloseButton={false}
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
          <DialogHeader className={cn("border-b px-5 py-3 pr-5 transition-[margin] sm:px-6 sm:pr-6", derivationOpen && "md:mr-[28rem]")}>
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <DialogTitle className="flex min-w-0 items-center gap-2"><Images className="size-5 shrink-0" /><span className="truncate">项目图库</span></DialogTitle>
                {projectName && <Badge variant="outline" className="max-w-full truncate">{projectName}</Badge>}
                {gallery.state && <Badge variant="muted">{gallery.matchingAssetCount} 项资产</Badge>}
              </div>
              <div className="flex w-full max-w-full shrink-0 flex-wrap items-center justify-end gap-2 sm:w-auto">
                <Button variant="outline" size="sm" onClick={() => {
                  setImportBoundAsset(null)
                  setImportOpen(true)
                }} disabled={!projectId}><ImagePlus />导入图片</Button>
                <Button ref={trashTriggerRef} variant="outline" size="sm" onClick={() => setTrashOpen(true)} disabled={!projectId}>
                  <Trash2 />回收站{trashCount ? ` ${trashCount}` : ""}
                </Button>
                {!derivationOpen && (
                  <DialogClose asChild>
                    <Button variant="outline" size="sm" aria-label="关闭项目图库">
                      <X />关闭
                    </Button>
                  </DialogClose>
                )}
              </div>
            </div>
            <DialogDescription className="sr-only">
              查看项目资产图片及其衍生版本。
            </DialogDescription>
          </DialogHeader>

          <GalleryToolbar
            derivationOpen={derivationOpen}
            enabledTypes={gallery.enabledTypes}
            toggleType={gallery.toggleType}
            visibleAssetCount={gallery.visibleAssets.length}
            allVisibleSelected={allVisibleSelected}
            visibleSelectedCount={visibleSelectedCount}
            selectVisibleAssets={gallery.selectVisibleAssets}
            poolConfig={pool.config}
            poolSaving={pool.saving}
            updatePool={(value) => void pool.update(value)}
            observedConcurrency={observedConcurrency}
            query={gallery.query}
            setQuery={gallery.setQuery}
            refresh={() => void gallery.refresh()}
            refreshing={gallery.refreshing}
            loading={gallery.loading}
            projectId={projectId}
          />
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
            {galleryRecoveryBatch && (
              <div role="alert" className="mb-4 flex items-center justify-between gap-3 rounded-lg border border-warning/35 bg-warning/8 px-4 py-3 text-xs">
                <span>
                  {galleryRecoveryBatch.recovery.message || "正在自动恢复已生成但未落库的图库图片，无需手动回收会话。"}
                </span>
                {galleryRecoveryBatch.recovery.state === "blocked" && (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={revisions.dispatchingIds.has(galleryRecoveryBatch.batchId)}
                    onClick={() => void revisions.recoverBatch(galleryRecoveryBatch)}
                  >
                    <RefreshCw />重新检查恢复状态
                  </Button>
                )}
              </div>
            )}
            {!galleryRecoveryBatch && activeGalleryWorkerBatch && (
              <div role="status" className="mb-4 rounded-lg border border-border bg-muted/40 px-4 py-3 text-xs">
                图库任务正在执行，系统会在落库中断时自动保留 claim 并恢复。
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
                <div><ImageIcon className="mx-auto size-12 opacity-55" /><p className="mt-3 text-sm font-semibold text-foreground">这个项目还没有图库图片</p><p className="mt-1 text-xs">可以完成资产出图，或直接从本地导入图片。</p><Button variant="outline" className="mt-4" onClick={() => setImportOpen(true)}><ImagePlus />导入图片</Button></div>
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
                onDeleteAsset={(asset) => void deleteImages(asset, asset.currentImageId, "asset")}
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
        onDelete={(asset, imageId, scope) => void deleteImages(asset, imageId, scope)}
        onImportVersion={(asset) => {
          gallery.setLightboxOpen(false)
          setImportBoundAsset(asset)
          setImportOpen(true)
        }}
        onBindExternal={(asset) => {
          gallery.setLightboxOpen(false)
          setBindingRequest({ externalAssetId: asset.storageAssetId, targetAsset: null })
          setBindingOpen(true)
        }}
        onChooseExternal={(asset) => {
          gallery.setLightboxOpen(false)
          setBindingRequest({ externalAssetId: null, targetAsset: asset })
          setBindingOpen(true)
        }}
        onUnbindExternal={(externalAssetId) => {
          if (!projectId || !window.confirm("解除绑定后，这条外部图片版本链会重新显示在“外部资产”筛选中。确定继续吗？")) return
          void adapter.unbindExternalAsset({ projectId, externalAssetId }).then(async () => {
            gallery.setLightboxOpen(false)
            notify("已解除绑定，外部资产卡片已恢复显示")
            await gallery.refresh()
          }).catch((error) => notify(error instanceof Error ? error.message : "解除绑定失败", "error"))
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

      <GalleryImportDialog
        open={open && importOpen}
        onOpenChange={(next) => {
          setImportOpen(next)
          if (!next) setImportBoundAsset(null)
        }}
        projectId={projectId}
        adapter={adapter}
        notify={notify}
        boundAsset={importBoundAsset}
        onChanged={async ({ mode, imageIds }) => {
          if (mode === "external") {
            gallery.showOnlyType("external")
            gallery.selectImages(imageIds)
          } else {
            await gallery.refresh()
          }
          await refreshTrashCount()
        }}
        onContinueDerivation={(imageIds) => {
          gallery.showOnlyType("external")
          gallery.selectImages(imageIds)
          setPendingDerivationImageIds(imageIds)
          setImportOpen(false)
          notify("正在载入新导入的外部资产，随后打开衍生生成")
        }}
      />

      <GalleryTrashDrawer
        open={open && trashOpen}
        onOpenChange={setTrashOpen}
        projectId={projectId}
        adapter={adapter}
        notify={notify}
        returnFocusRef={trashTriggerRef}
        onChanged={async () => {
          await gallery.refresh()
          await refreshTrashCount()
        }}
      />

      <GalleryBindingDialog
        open={open && bindingOpen}
        onOpenChange={(next) => {
          setBindingOpen(next)
          if (!next) setBindingRequest(null)
        }}
        projectId={projectId}
        adapter={adapter}
        notify={notify}
        request={bindingRequest}
        externalAssets={(gallery.state?.assets ?? []).filter((asset) => asset.assetType === "external")}
        onChanged={gallery.refresh}
      />

    </>
  )
}
