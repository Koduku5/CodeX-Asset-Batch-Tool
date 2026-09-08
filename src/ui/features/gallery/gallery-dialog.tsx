import * as React from "react"
import {
  ImagePlus,
  LoaderCircle,
  RefreshCw,
  Sparkles,
  X,
} from "lucide-react"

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
import { GalleryBatchProgress } from "@/features/gallery/gallery-batch-progress"
import { GalleryGridSkeleton } from "@/features/gallery/gallery-grid"
import { GalleryStyleBrowser } from "@/features/gallery/gallery-style-browser"
import { useGalleryStyles } from "@/features/gallery/use-gallery-styles"
import { GalleryDerivationDrawer } from "@/features/gallery/gallery-derivation-drawer"
import { GalleryDerivationBatches } from "@/features/gallery/gallery-derivation-batches"
import { GalleryLightbox } from "@/features/gallery/gallery-lightbox"
import { GalleryRevisionReview } from "@/features/gallery/gallery-revision-review"
import {
  galleryTerminalRevisionFingerprint,
  shouldRefreshGalleryForRevisionSnapshot,
} from "@/features/gallery/gallery-terminal-refresh.mjs"
import { GalleryImportDialog } from "@/features/gallery/gallery-import-dialog"
import { GalleryTrashDrawer } from "@/features/gallery/gallery-trash-drawer"
import { GalleryBindingDialog } from "@/features/gallery/gallery-binding-dialog"
import { GalleryRevisionDialog } from "@/features/gallery/gallery-revision-dialog"
import { GalleryToolRail } from "@/features/gallery/gallery-tool-rail"
import { GalleryToolbar } from "@/features/gallery/gallery-toolbar"
import { SeriesReuseDialog } from "@/features/series/series-reuse-dialog"
import { SeriesGalleryDialog } from '@/features/series/series-gallery-dialog'
import type {
  GalleryAdapterLike,
  GalleryAsset,
  GalleryNotify,
  GalleryState,
} from "@/features/gallery/gallery-types"
import { useGallery } from "@/features/gallery/use-gallery"
import { useGalleryRevisionBatches } from "@/features/gallery/use-gallery-revision-batches"
import type { ProjectFileSelectionRequest } from "@/lib/app-types"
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
  initialSurface = "gallery",
  onStateChange,
  presentation = "dialog",
  imageImportRequest = null,
  onImageImportRequestHandled,
  seriesEnabled = false,
  projectBusy = false,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  adapter: GalleryAdapterLike
  projectId: string | null
  projectName: string | null
  notify: GalleryNotify
  revisions: ReturnType<typeof useGalleryRevisionBatches>
  returnFocusRef?: React.RefObject<HTMLButtonElement | null>
  initialSurface?: "gallery" | "trash"
  onStateChange?: (state: GalleryState | null) => void
  presentation?: "dialog" | "workspace"
  imageImportRequest?: ProjectFileSelectionRequest | null
  onImageImportRequestHandled?: (requestId: number) => void
  seriesEnabled?: boolean
  projectBusy?: boolean
}) {
  const workspace = presentation === "workspace"
  const gallery = useGallery({ adapter, notify, open, projectId })
  const catalog = useGalleryStyles(adapter, projectId, open, gallery.state)
  const [organized, setOrganized] = React.useState(false)
  const [reviewMode, setReviewMode] = React.useState(false)
  const [derivationRefresh, setDerivationRefresh] = React.useState(0)
  React.useEffect(() => {
    try { setOrganized(localStorage.getItem(`gallery-organized:${projectId}`) === "true") }
    catch { setOrganized(false) }
  }, [projectId])
  const chooseOrganized = (value: boolean) => {
    setOrganized(value)
    try { localStorage.setItem(`gallery-organized:${projectId}`, String(value)) } catch { /* In-memory preference remains available. */ }
  }
  const activeProjectId = React.useRef(projectId)
  activeProjectId.current = projectId
  const [revisionOpen, setRevisionOpen] = React.useState(false)
  const [revisionTarget, setRevisionTarget] = React.useState<{
    asset: (typeof gallery.selectedAssets)[number]
    imageId: string
    label?: string
  } | null>(null)
  const [derivationOpen, setDerivationOpen] = React.useState(false)
  const [derivationTarget, setDerivationTarget] = React.useState<{ asset: GalleryAsset; imageId: string } | null>(null)
  const [importOpen, setImportOpen] = React.useState(false)
  const [importBoundAsset, setImportBoundAsset] = React.useState<GalleryAsset | null>(null)
  const [trashOpen, setTrashOpen] = React.useState(false)
  const [deleting, setDeleting] = React.useState(false)
  const [bindingOpen, setBindingOpen] = React.useState(false)
  const [pendingDerivationImageIds, setPendingDerivationImageIds] = React.useState<readonly string[]>([])
  const [bindingRequest, setBindingRequest] = React.useState<
    | { externalAssetId: string; targetAsset: null }
    | { externalAssetId: null; targetAsset: GalleryAsset }
    | null
  >(null)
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
    () => selectedAssets.filter((asset) => (
      asset.assetType === "characters" || asset.assetType === "external"
    )).length,
    [selectedAssets],
  )
  const imageUrl = React.useCallback(
    (imageId: string) => projectId ? adapter.imageUrl({ projectId, imageId }) : "",
    [adapter, projectId],
  )

  React.useEffect(() => {
    setRevisionOpen(false)
    setRevisionTarget(null)
    setReviewMode(false)
    setDerivationOpen(false)
    setDerivationTarget(null)
    setImportOpen(false)
    setImportBoundAsset(null)
    setTrashOpen(open && initialSurface === "trash")
    setBindingOpen(false)
    setBindingRequest(null)
    setPendingDerivationImageIds([])
  }, [initialSurface, open, projectId])

  React.useEffect(() => {
    if (!open || !projectId || imageImportRequest?.projectId !== projectId) return
    setImportBoundAsset(null)
    setImportOpen(true)
  }, [imageImportRequest, open, projectId])

  React.useEffect(() => {
    onStateChange?.(gallery.state)
  }, [gallery.state, onStateChange])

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
      await gallery.refresh()
      if (selected?.reviewStatus === "current") setTrashOpen(true)
    } catch (error) {
      notify(error instanceof Error ? error.message : "删除图库图片失败", "error")
    } finally {
      setDeleting(false)
    }
  }, [adapter, deleting, gallery, notify, projectId])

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
    () => galleryTerminalRevisionFingerprint(revisions.batches),
    [revisions.batches],
  )
  const retryablePreparationBatch = revisions.batches.find((batch) => batch.canRetryPreparation) ?? null
  const thumbnailUrl = React.useCallback(
    (imageId: string) => projectId ? adapter.thumbnailUrl({ projectId, imageId }) : "",
    [adapter, projectId],
  )
  const previousTerminalFingerprint = React.useRef<string | null>(null)
  React.useEffect(() => {
    if (!open) {
      previousTerminalFingerprint.current = null
      return
    }
    const previous = previousTerminalFingerprint.current
    previousTerminalFingerprint.current = terminalRevisionFingerprint
    if (shouldRefreshGalleryForRevisionSnapshot({
      previousFingerprint: previous,
      nextFingerprint: terminalRevisionFingerprint,
    })) void gallery.refresh()
  }, [gallery, open, terminalRevisionFingerprint])

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange} modal={!workspace}>
        <DialogContent
          portalled={!workspace}
          showOverlay={!workspace}
          showCloseButton={false}
          role={workspace ? "region" : undefined}
          aria-label={workspace ? "项目图库工作区" : undefined}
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
          className={cn(
            "studio-control-theme dark grid h-[calc(100dvh-1.5rem)] w-[calc(100vw-1.5rem)] max-w-none grid-rows-[auto_minmax(0,1fr)_auto] gap-0 overflow-hidden p-0 sm:p-0",
            workspace && "command-destination-surface !static !top-auto !left-auto !h-full !max-h-none !w-full !translate-x-0 !translate-y-0 !rounded-none !border-0 data-[state=closed]:animate-none data-[state=open]:animate-none",
            workspace && initialSurface === "trash" && "hidden",
          )}
        >
          <DialogHeader className="sr-only">
            <DialogTitle>项目图库{projectName ? ` · ${projectName}` : ""}</DialogTitle>
            <DialogDescription className="sr-only">查看项目资产图片及其衍生版本。</DialogDescription>
          </DialogHeader>

          <GalleryToolbar
            actions={(
              <div className="flex items-center gap-2">
                <Button variant={reviewMode ? "default" : "outline"} size="sm" aria-pressed={reviewMode} onClick={() => {
                  setReviewMode((value) => !value)
                  gallery.clearSelection()
                  setDerivationOpen(false)
                }}>{reviewMode ? "返回图库" : "返修审核"}</Button>
                {seriesEnabled && projectId && <SeriesReuseDialog projectId={projectId} busy={projectBusy} onChanged={async () => {
                  if (activeProjectId.current !== projectId) return
                  gallery.clearSelection()
                  gallery.setLightboxOpen(false)
                  await gallery.refresh()
                }} />}
                {seriesEnabled && projectId && <SeriesGalleryDialog key={projectId} projectId={projectId} busy={projectBusy} onChanged={gallery.refresh} />}
                <Button variant="outline" size="sm" onClick={() => {
                  setImportBoundAsset(null)
                  setImportOpen(true)
                }} disabled={!projectId}><ImagePlus />导入图片</Button>
                {!workspace && !derivationOpen && (
                  <DialogClose asChild>
                    <Button variant="ghost" size="icon-sm" aria-label="关闭项目图库"><X /></Button>
                  </DialogClose>
                )}
              </div>
            )}
            derivationOpen={derivationOpen}
            enabledTypes={gallery.enabledTypes}
            showAllTypes={gallery.showAllTypes}
            showOnlyType={gallery.showOnlyType}
            query={gallery.query}
            setQuery={gallery.setQuery}
            refresh={() => void gallery.refresh()}
            refreshing={gallery.refreshing}
            loading={gallery.loading}
            projectId={projectId}
            organized={organized}
            setOrganized={chooseOrganized}
          />
          <main className={cn("min-h-0 overflow-y-auto p-4 transition-[margin] sm:p-5", derivationOpen && "md:mr-[28rem]")} aria-busy={gallery.loading || gallery.refreshing}>
            {seriesEnabled && <p className="mb-3 text-sm text-muted-foreground">{projectName}</p>}
            <GalleryBatchProgress batches={revisions.batches} loading={revisions.loading} />
            <GalleryDerivationBatches key={`derivation-batches:${projectId}`} projectId={projectId} adapter={adapter} notify={notify}
              refreshVersion={derivationRefresh} onImagesChanged={() => void gallery.refresh()} />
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
            {revisions.error && (
              <div role="alert" className="mb-4 rounded-lg border border-destructive/35 bg-destructive/8 px-4 py-3 text-xs">
                {revisions.error}
              </div>
            )}
            {gallery.error && gallery.state && (
              <div role="alert" className="mb-4 flex items-center justify-between gap-3 rounded-lg border border-destructive/35 bg-destructive/8 px-4 py-3 text-xs">
                <span>{gallery.error}</span>
                <Button variant="outline" size="sm" onClick={() => void gallery.refresh()}>重试</Button>
              </div>
            )}
            {reviewMode && projectId ? (
              <GalleryRevisionReview key={projectId} projectId={projectId} adapter={adapter} notify={notify}
                query={gallery.query} types={[...gallery.enabledTypes]} refreshToken={gallery.state}
                imageUrl={imageUrl} onChanged={gallery.refresh}
                onRevise={async (item) => {
                  const asset = await gallery.ensureAsset(item.assetId)
                  setRevisionTarget({ asset, imageId: item.imageId, label: `${item.assetName}${item.purpose === "primary" ? "" : ` · ${item.purposeTitle ?? item.purpose}`} · ${item.revisionNumber ? `返修 ${item.revisionNumber}` : "原始版本"}` })
                  setRevisionOpen(true)
                }} />
            ) : catalog.loading && !catalog.styles.length ? (
              <GalleryGridSkeleton />
            ) : catalog.error ? (
              <div role="alert"><p>{catalog.error}</p><Button variant="outline" onClick={catalog.retry}>重新读取造型</Button></div>
            ) : (
              <GalleryStyleBrowser
                key={projectId}
                styles={catalog.styles}
                organized={organized}
                query={gallery.query}
                enabledTypes={gallery.enabledTypes}
                imageUrl={thumbnailUrl}
                selectedImageIds={gallery.selectedImageIds}
                onOpen={async (style) => {
                  await gallery.ensureAsset(style.assetId ?? style.galleryStyleId)
                  gallery.openLightbox(style.assetId ?? style.galleryStyleId)
                }}
                onSelect={async (style, checked) => {
                  if (!style.currentImageId) return
                  await gallery.ensureAsset(style.assetId ?? style.galleryStyleId)
                  gallery.toggleSelection(style.currentImageId, checked)
                }}
                onDelete={async (style) => {
                  if (!style.currentImageId) return
                  const asset = await gallery.ensureAsset(style.assetId ?? style.galleryStyleId)
                  await deleteImages(asset, style.currentImageId, "asset")
                }}
              />
            )}
          </main>

          {!reviewMode && <footer className={cn("flex min-h-14 flex-wrap items-center justify-between gap-3 border-t bg-background px-5 py-3 text-foreground transition-[margin] sm:px-6", derivationOpen && "md:mr-[28rem]")}>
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
          </footer>}

          {!reviewMode && <GalleryToolRail
            ref={derivationTriggerRef}
            open={derivationOpen}
            selectedCount={selectedCharacterCount}
            onOpen={() => { setDerivationTarget(null); setDerivationVisibility(true) }}
          />}
          <GalleryDerivationDrawer
            open={derivationOpen}
            onOpenChange={setDerivationVisibility}
            projectId={projectId}
            assets={derivationTarget ? [derivationTarget.asset] : selectedAssets}
            imageIds={derivationTarget ? [derivationTarget.imageId] : undefined}
            adapter={adapter}
            notify={notify}
            onCreated={async () => {
              setDerivationRefresh((value) => value + 1)
              gallery.clearSelection()
              await Promise.all([gallery.refresh(), revisions.refresh()])
            }}
          />
        </DialogContent>
      </Dialog>

      <GalleryLightbox
        style={catalog.styles.find((style) => (style.assetId ?? style.galleryStyleId) === gallery.lightboxAsset?.assetId)}
        open={open && Boolean(gallery.lightboxAsset)}
        onOpenChange={gallery.setLightboxOpen}
        asset={gallery.lightboxAsset}
        primaryGroup={gallery.lightboxPrimaryGroup}
        imageGroups={gallery.lightboxGroups}
        organized={organized}
        imageGroupLoading={gallery.lightboxImageGroupLoading}
        imageGroupError={gallery.lightboxImageGroupError}
        retryImageGroup={gallery.retryLightboxImageGroup}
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
        onDerive={(asset, imageId) => {
          gallery.setLightboxOpen(false)
          setDerivationTarget({ asset, imageId })
          setDerivationVisibility(true)
        }}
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
        sourceLabel={revisionTarget?.label}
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
        fileSelectionRequest={imageImportRequest?.projectId === projectId ? imageImportRequest : null}
        onFileSelectionRequestHandled={onImageImportRequestHandled}
        onChanged={async ({ mode, imageIds }) => {
          if (mode === "external") {
            gallery.showOnlyType("external")
            gallery.selectImages(imageIds)
          } else {
            await gallery.refresh()
          }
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
        onChanged={async () => {
          await gallery.refresh()
        }}
        presentation={workspace && initialSurface === "trash" ? "workspace" : "dialog"}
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
