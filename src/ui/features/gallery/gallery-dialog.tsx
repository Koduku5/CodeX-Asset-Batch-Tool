import * as React from "react"
import {
  ArrowLeft,
  ImagePlus,
  LoaderCircle,
  X,
} from "lucide-react"

import { Switch } from "@/components/ui/switch"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { GalleryBatchProgress } from "@/features/gallery/gallery-batch-progress"
import { GalleryGridSkeleton } from "@/features/gallery/gallery-grid"
import { GalleryStyleBrowser } from "@/features/gallery/gallery-style-browser"
import { useGalleryBrowse } from "@/features/gallery/use-gallery-browse"
import { GalleryDerivationDrawer } from "@/features/gallery/gallery-derivation-drawer"
import { useGalleryDerivationBatches } from "@/features/gallery/gallery-derivation-batches"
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
import { GallerySelectionBar } from "@/features/gallery/gallery-selection-bar"
import { prepareAndCommitGallerySelection } from "@/features/gallery/gallery-selection.mjs"
import { GalleryToolbar } from "@/features/gallery/gallery-toolbar"
import { GalleryExportButton } from "@/features/gallery/gallery-export-button"
import {
  createGalleryInteractionState,
  createGalleryRefreshSession,
  reduceGalleryInteractionState,
} from "@/features/gallery/gallery-interaction-session.mjs"
import { SeriesGalleryDialog } from '@/features/series/series-gallery-dialog'
import { useSeriesGallery } from '@/features/series/use-series-gallery'
import { GalleryStyleSourceButton } from '@/features/series/series-style-source'
import type {
  GalleryAdapterLike,
  GalleryAsset,
  GalleryNotify,
} from "@/features/gallery/gallery-types"
import { useGallery } from "@/features/gallery/use-gallery"
import { useGalleryRevisionBatches } from "@/features/gallery/use-gallery-revision-batches"
import type { ProjectFileSelectionRequest } from "@/lib/app-types"
import { cn } from "@/lib/utils"

export function GalleryDialog({
  open,
  onOpenChange,
  onReturnToMonitor,
  adapter,
  projectId,
  projectName,
  notify,
  revisions,
  returnFocusRef,
  initialSurface = "gallery",
  onStateInvalidated,
  presentation = "dialog",
  imageImportRequest = null,
  onImageImportRequestHandled,
  seriesEnabled = false,
  projectBusy = false,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onReturnToMonitor?: () => void
  adapter: GalleryAdapterLike
  projectId: string | null
  projectName: string | null
  notify: GalleryNotify
  revisions: ReturnType<typeof useGalleryRevisionBatches>
  returnFocusRef?: React.RefObject<HTMLButtonElement | null>
  initialSurface?: "gallery" | "trash"
  onStateInvalidated?: () => void | Promise<unknown>
  presentation?: "dialog" | "workspace"
  imageImportRequest?: ProjectFileSelectionRequest | null
  onImageImportRequestHandled?: (requestId: number) => void
  seriesEnabled?: boolean
  projectBusy?: boolean
}) {
  const workspace = presentation === "workspace"
  const [interaction, dispatchInteraction] = React.useReducer(
    reduceGalleryInteractionState,
    initialSurface,
    createGalleryInteractionState,
  )
  const activeSurface = interaction.surface
  const lightboxSurface = activeSurface.kind === "lightbox" ? activeSurface : null
  const revisionSurface = activeSurface.kind === "revision" ? activeSurface : null
  const derivationSurface = activeSurface.kind === "derivation" ? activeSurface : null
  const importSurface = activeSurface.kind === "import" ? activeSurface : null
  const bindingSurface = activeSurface.kind === "binding" ? activeSurface : null
  const waitingSurface = activeSurface.kind === "waiting-for-imported-selection" ? activeSurface : null
  const reviewMode = interaction.reviewMode
  const derivationOpen = Boolean(derivationSurface)
  const [organized, setOrganized] = React.useState(false)
  const [browseEntityId, setBrowseEntityId] = React.useState<string | null>(null)
  React.useEffect(() => {
    try { setOrganized(localStorage.getItem(`gallery-organized:${projectId}`) === "true") }
    catch { setOrganized(false) }
  }, [projectId])
  const chooseOrganized = (value: boolean) => {
    setOrganized(value)
    setBrowseEntityId(null)
    try { localStorage.setItem(`gallery-organized:${projectId}`, String(value)) } catch { /* In-memory preference remains available. */ }
  }
  const gallery = useGallery({
    adapter,
    lightboxAssetId: lightboxSurface?.assetId ?? null,
    notify,
    open,
    projectId,
    autoLoad: false,
  })
  const browse = useGalleryBrowse({
    adapter,
    enabled: true,
    enabledTypes: gallery.enabledTypes,
    entityId: organized ? browseEntityId : null,
    open,
    projectId,
    query: gallery.query,
    view: organized && !browseEntityId ? "entities" : "styles",
  })
  const visibleStyles = browse.styles
  const [derivationRefresh, setDerivationRefresh] = React.useState(0)
  const refreshDerivationBatches = React.useCallback(
    () => setDerivationRefresh((value) => value + 1),
    [],
  )
  const refreshSession = React.useMemo(() => createGalleryRefreshSession({
    clearSelection: gallery.clearSelection,
    invalidateDetails: gallery.invalidateMutationState,
    markHistoriesStale: gallery.markImageGroupHistoriesStale,
    invalidateBrowse: browse.invalidate,
    refreshBrowse: browse.refresh,
    notifySharedViews: onStateInvalidated,
    refreshRevisionBatches: revisions.refresh,
    refreshDerivationBatches,
  }), [
    browse.invalidate,
    browse.refresh,
    gallery.clearSelection,
    gallery.invalidateMutationState,
    gallery.markImageGroupHistoriesStale,
    onStateInvalidated,
    refreshDerivationBatches,
    revisions.refresh,
  ])
  const refreshGallery = React.useCallback(
    () => refreshSession.run("manual"),
    [refreshSession],
  )
  const refreshAfterMutation = React.useCallback(
    () => refreshSession.run("gallery-structure-changed"),
    [refreshSession],
  )
  const refreshAfterProducedMutation = React.useCallback(
    () => refreshSession.run("images-produced"),
    [refreshSession],
  )
  const refreshAfterCurrentChange = React.useCallback(
    () => refreshSession.run("current-image-changed"),
    [refreshSession],
  )
  const seriesCatalog = useSeriesGallery({ projectId, enabled: seriesEnabled && open, onChanged: refreshAfterProducedMutation })
  const derivations = useGalleryDerivationBatches({ projectId, adapter, notify, open, refreshVersion: derivationRefresh, onImagesChanged: () => void refreshAfterProducedMutation() })
  const [deleting, setDeleting] = React.useState(false)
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
  const previewUrl = React.useCallback(
    (imageId: string) => projectId ? adapter.previewUrl({ projectId, imageId }) : "",
    [adapter, projectId],
  )

  React.useEffect(() => {
    dispatchInteraction({ type: "reset", initialSurface })
    setBrowseEntityId(null)
  }, [initialSurface, open, projectId])

  React.useEffect(() => {
    setBrowseEntityId(null)
  }, [gallery.enabledTypes, gallery.query, organized])

  React.useEffect(() => {
    if (!open || !projectId || imageImportRequest?.projectId !== projectId) return
    dispatchInteraction({ type: "open-import", boundAsset: null })
  }, [imageImportRequest, open, projectId])

  const deleteImages = React.useCallback(async (
    asset: GalleryAsset,
    imageId: string,
    scope: "single" | "branch" | "asset",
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
      : scope === "single"
        ? `仅将“${asset.assetName}”的这一个版本移入回收站。后续返修和其他历史版本保留；若删除的是当前图片，会改用该组其他有效版本。`
        : `将“${asset.assetName}”的所选版本及其后续返修分支移入回收站（当前已加载 ${descendants.size} 张，完整范围由服务端核对）。不在这条分支中的图片保留。`
    if (!window.confirm(`${description}\n\n删除内容保留 7 天，可在项目图库回收站恢复。`)) return
    setDeleting(true)
    try {
      const result = await adapter.deleteGalleryImages({ projectId, imageId, scope }) as { deletedCount?: number }
      dispatchInteraction({ type: "close-surface" })
      notify(`已将 ${result.deletedCount ?? (scope === "asset" ? asset.versionCount : scope === "single" ? 1 : descendants.size)} 张图片移入回收站，将在 7 天后永久清理`)
      await refreshAfterMutation()
      if (scope === "asset" && selected?.reviewStatus === "current") {
        dispatchInteraction({ type: "open-trash" })
      }
    } catch (error) {
      notify(error instanceof Error ? error.message : "删除图库图片失败", "error")
    } finally {
      setDeleting(false)
    }
  }, [adapter, deleting, gallery, notify, projectId, refreshAfterMutation])

  const setDerivationVisibility = React.useCallback((next: boolean) => {
    dispatchInteraction(next
      ? { type: "open-derivation", target: derivationSurface?.target ?? null }
      : { type: "close-surface" })
    if (!next) {
      window.requestAnimationFrame(() => derivationTriggerRef.current?.focus())
    }
  }, [derivationSurface?.target])

  React.useEffect(() => {
    if (!waitingSurface?.imageIds.length) return
    const availableImageIds = new Set(selectedAssets.map((asset) => asset.currentImageId))
    dispatchInteraction({
      type: "selected-images-available",
      imageIds: [...availableImageIds],
    })
  }, [selectedAssets, waitingSurface])

  const terminalRevisionFingerprint = React.useMemo(
    () => galleryTerminalRevisionFingerprint(revisions.batches),
    [revisions.batches],
  )
  const thumbnailUrl = React.useCallback(
    (imageId: string) => projectId ? adapter.thumbnailUrl({ projectId, imageId }) : "",
    [adapter, projectId],
  )
  const browserLoading = browse.loading
  const browserRefreshing = browse.refreshing
  const browserError = browse.error
  const browserReady = browse.ready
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
    })) void refreshAfterProducedMutation()
  }, [open, refreshAfterProducedMutation, terminalRevisionFingerprint])

  const reviewToggle = (
    <label className="gallery-review-toggle inline-flex cursor-pointer items-center gap-3 rounded-xl px-3 py-2 text-sm font-medium">
      <Switch checked={reviewMode} onCheckedChange={(checked) => {
        dispatchInteraction({ type: "set-review-mode", enabled: checked })
        gallery.clearSelection()
      }} aria-label="返修审核" />
      返修审核<span className="text-xs text-muted-foreground">{reviewMode ? "已开启" : "已关闭"}</span>
    </label>
  )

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
            "studio-control-theme studio-workspace-theme studio-workspace-backdrop dark grid h-[calc(100dvh-1.5rem)] w-[calc(100vw-1.5rem)] max-w-none grid-rows-[auto_minmax(0,1fr)_auto] gap-0 overflow-hidden p-0 sm:p-0",
            workspace && "command-destination-surface !static !top-auto !left-auto !h-full !max-h-none !w-full !translate-x-0 !translate-y-0 !rounded-none !border-0 data-[state=closed]:animate-none data-[state=open]:animate-none",
            workspace && initialSurface === "trash" && "hidden",
          )}
        >
          <DialogHeader className="sr-only">
            <DialogTitle>项目图库{projectName ? ` · ${projectName}` : ""}</DialogTitle>
            <DialogDescription className="sr-only">查看项目资产图片及其衍生版本。</DialogDescription>
          </DialogHeader>

          <GalleryToolbar
            navigation={(
              <>
                {workspace && onReturnToMonitor && <Button variant="outline" size="sm" onClick={onReturnToMonitor}><ArrowLeft />返回监听</Button>}
              </>
            )}
            actions={(
              <>
                {seriesEnabled && projectId && <SeriesGalleryDialog key={projectId} catalog={seriesCatalog} busy={projectBusy} localImageUrl={imageUrl} />}
                <GalleryExportButton projectId={projectId} notify={notify} />
                <Button variant="outline" size="sm" onClick={() => {
                  dispatchInteraction({ type: "open-import", boundAsset: null })
                }} disabled={!projectId}><ImagePlus />导入图片</Button>
                {!workspace && !derivationOpen && (
                  <DialogClose asChild>
                    <Button variant="ghost" size="icon-sm" aria-label="关闭项目图库"><X /></Button>
                  </DialogClose>
                )}
              </>
            )}
            derivationOpen={derivationOpen}
            enabledTypes={gallery.enabledTypes}
            showAllTypes={gallery.showAllTypes}
            showOnlyType={gallery.showOnlyType}
            query={gallery.query}
            setQuery={gallery.setQuery}
            refresh={() => void refreshGallery()}
            refreshing={browserRefreshing}
            loading={browserLoading}
            projectId={projectId}
            organized={organized}
            setOrganized={chooseOrganized}
            sync={browse.sync}
            maintenance={browse.maintenance}
          />
          <main className={cn("min-h-0 overflow-y-auto p-4 transition-[margin] sm:p-5", derivationOpen && "md:mr-[28rem]")} aria-busy={browserLoading || browserRefreshing}>
            {seriesEnabled && <div className="mb-3 flex flex-wrap items-center gap-2 text-sm text-muted-foreground"><p>本季图库 · {projectName}</p>
              {seriesCatalog.error && <Button variant="ghost" size="sm" onClick={() => void seriesCatalog.load()}>来源信息读取失败，重试</Button>}</div>}
            <GalleryBatchProgress batches={revisions.batches} loading={revisions.loading} derivations={derivations}
              error={revisions.error} retrying={revisions.dispatchingIds} retry={(batch) => void revisions.retryBatch(batch)} />
            {browse.error && browse.ready && (
              <div role="alert" className="mb-4 flex items-center justify-between gap-3 rounded-lg border border-destructive/35 bg-destructive/8 px-4 py-3 text-xs">
                <span>{browse.error}</span>
                <Button variant="outline" size="sm" onClick={() => void browse.retry()}>重试</Button>
              </div>
            )}
            {reviewMode && projectId ? (
              <>
              <div className="mb-3">{reviewToggle}</div>
              <GalleryRevisionReview key={projectId} projectId={projectId} adapter={adapter} notify={notify}
                query={gallery.query} types={[...gallery.enabledTypes]} refreshToken={gallery.state}
                thumbnailUrl={thumbnailUrl} onChanged={() => refreshAfterMutation()}
                onRevise={async (item) => {
                  const asset = await gallery.ensureAsset(item.assetId)
                  dispatchInteraction({
                    type: "open-revision",
                    target: { asset, imageId: item.imageId, label: `${item.assetName}${item.purpose === "primary" ? "" : ` · ${item.purposeTitle ?? item.purpose}`} · ${item.revisionNumber ? `返修 ${item.revisionNumber}` : "原始版本"}` },
                  })
                }} />
              </>
            ) : browserLoading && !browserReady ? (
              <GalleryGridSkeleton />
            ) : browserError && !browserReady ? (
              <div role="alert"><p>{browserError}</p><Button variant="outline" onClick={browse.retry}>重新读取造型</Button></div>
            ) : (
              <GalleryStyleBrowser
                key={projectId}
                toolbar={reviewToggle}
                styles={visibleStyles}
                emptyMessage="暂无图片。完成出图或导入图片后会显示在这里。"
                renderContext={seriesEnabled ? (style) => <GalleryStyleSourceButton style={style} catalog={seriesCatalog} busy={projectBusy} localImageUrl={imageUrl} /> : undefined}
                organized={organized}
                entityId={browseEntityId}
                onEntityChange={setBrowseEntityId}
                query={gallery.query}
                enabledTypes={gallery.enabledTypes}
                imageUrl={thumbnailUrl}
                selectedImageIds={gallery.selectedImageIds}
                onOpen={async (style) => {
                  const imageAssetId = style.assetId ?? style.imageAssetId ?? style.galleryStyleId
                  dispatchInteraction({
                    type: "open-lightbox",
                    assetId: imageAssetId,
                    imageId: style.currentImageId ?? style.coverImageId ?? null,
                  })
                }}
                onSelect={async (styles, checked) => {
                  const selectable = styles.filter((style) => style.currentImageId)
                  await prepareAndCommitGallerySelection({
                    items: selectable,
                    checked,
                    prepare: (style) => gallery.ensureAsset(
                      style.assetId ?? style.imageAssetId ?? style.galleryStyleId,
                    ),
                    imageId: (style) => style.currentImageId!,
                    commit: gallery.toggleSelections,
                  })
                }}
                hasMore={browse.hasMore}
                loadingMore={browse.loadingMore}
                onLoadMore={browse.loadMore}
                total={browse.total}

              />
            )}
          </main>

          {!reviewMode && <GallerySelectionBar count={orderedSelectedImageIds.length} derivationOpen={derivationOpen}
            onClear={gallery.clearSelection}
            onRevise={() => dispatchInteraction({ type: "open-revision", target: null })}
            onApplyPreset={() => dispatchInteraction({ type: "open-derivation", target: null })} />}

          {!reviewMode && <GalleryToolRail
            ref={derivationTriggerRef}
            open={derivationOpen}
            selectedCount={selectedCharacterCount}
            onOpen={() => dispatchInteraction({ type: "open-derivation", target: null })}
          />}
          <GalleryDerivationDrawer
            open={derivationOpen}
            onOpenChange={setDerivationVisibility}
            projectId={projectId}
            assets={derivationSurface?.target ? [derivationSurface.target.asset] : selectedAssets}
            imageIds={derivationSurface?.target ? [derivationSurface.target.imageId] : undefined}
            adapter={adapter}
            notify={notify}
            onCreated={async () => {
              await refreshSession.run("derivation-batch-created")
            }}
          />
        </DialogContent>
      </Dialog>

      <GalleryLightbox
        style={visibleStyles.find((style) => (style.assetId ?? style.imageAssetId ?? style.galleryStyleId) === lightboxSurface?.assetId)}
        open={open && Boolean(lightboxSurface)}
        onOpenChange={(next) => {
          if (!next) dispatchInteraction({ type: "close-surface" })
        }}
        asset={gallery.lightboxAsset}
        bootstrapName={visibleStyles.find((style) => (style.assetId ?? style.imageAssetId ?? style.galleryStyleId) === lightboxSurface?.assetId)?.name ?? "图库图片"}
        initialImageId={lightboxSurface?.initialImageId ?? null}
        primaryGroup={gallery.lightboxPrimaryGroup}
        imageGroups={gallery.lightboxGroups}
        organized={organized}
        imageGroupLoading={gallery.lightboxImageGroupLoading}
        imageGroupError={gallery.lightboxImageGroupError}
        retryImageGroup={gallery.retryLightboxImageGroup}
        imageUrl={imageUrl}
        previewUrl={previewUrl}
        thumbnailUrl={thumbnailUrl}
        groupDetailLoadingIds={gallery.lightboxGroupDetailLoadingIds}
        groupDetailErrors={gallery.lightboxGroupDetailErrors}
        groupHistories={gallery.lightboxGroupHistories}
        loadImageGroupDetail={gallery.loadLightboxGroupDetail}
        loadMoreImageGroupHistory={gallery.loadMoreLightboxGroupHistory}
        refreshImageGroupHistory={gallery.refreshLightboxGroupHistory}
        detailsByImageId={gallery.detailsByImageId}
        detailLoadingIds={gallery.detailLoadingIds}
        detailErrors={gallery.detailErrors}
        loadImageDetail={gallery.loadImageDetail}
        onSetCurrent={async (asset, imageId) => {
          const changed = await gallery.setCurrentVersion(asset, imageId)
          if (changed) await refreshAfterCurrentChange()
          return changed
        }}
        updatingImageId={gallery.updatingImageId}
        onDerive={(asset, imageId) => {
          dispatchInteraction({ type: "open-derivation", target: { asset, imageId } })
        }}
        onRevise={(asset, imageId) => {
          dispatchInteraction({ type: "open-revision", target: { asset, imageId } })
        }}
        onDelete={(asset, imageId, scope) => void deleteImages(asset, imageId, scope)}
        onImportVersion={(asset) => {
          dispatchInteraction({ type: "open-import", boundAsset: asset })
        }}
        onBindExternal={(asset) => {
          dispatchInteraction({
            type: "open-binding",
            request: { externalAssetId: asset.storageAssetId, targetAsset: null },
          })
        }}
        onChooseExternal={(asset) => {
          dispatchInteraction({
            type: "open-binding",
            request: { externalAssetId: null, targetAsset: asset },
          })
        }}
        onUnbindExternal={(externalAssetId) => {
          if (!projectId || !window.confirm("解除绑定后，这条外部图片版本链会重新显示在“外部资产”筛选中。确定继续吗？")) return
          void adapter.unbindExternalAsset({ projectId, externalAssetId }).then(async () => {
            dispatchInteraction({ type: "close-surface" })
            notify("已解除绑定，外部资产卡片已恢复显示")
            await refreshAfterMutation()
          }).catch((error) => notify(error instanceof Error ? error.message : "解除绑定失败", "error"))
        }}
        notify={notify}
      />

      <GalleryRevisionDialog
        sourceLabel={revisionSurface?.target?.label}
        open={open && Boolean(revisionSurface)}
        onOpenChange={(next) => {
          if (!next) dispatchInteraction({ type: "close-surface" })
        }}
        projectId={projectId}
        assets={revisionSurface?.target ? [revisionSurface.target.asset] : selectedAssets}
        imageIds={revisionSurface?.target ? [revisionSurface.target.imageId] : orderedSelectedImageIds}
        referenceAssets={gallery.state?.assets ?? []}
        thumbnailUrl={thumbnailUrl}
        adapter={adapter}
        notify={notify}
        onCreated={async () => {
          await refreshSession.run("revision-batch-created")
        }}
      />

      <GalleryImportDialog
        open={open && Boolean(importSurface)}
        onOpenChange={(next) => {
          if (!next) dispatchInteraction({ type: "close-surface" })
        }}
        projectId={projectId}
        adapter={adapter}
        notify={notify}
        boundAsset={importSurface?.boundAsset ?? null}
        fileSelectionRequest={imageImportRequest?.projectId === projectId ? imageImportRequest : null}
        onFileSelectionRequestHandled={onImageImportRequestHandled}
        onChanged={async ({ mode, imageIds, assetIds }) => {
          await refreshAfterMutation()
          if (mode === "external") {
            gallery.showOnlyType("external")
            await Promise.all(assetIds.map((assetId) => gallery.ensureAsset(assetId)))
            gallery.selectImages(imageIds)
          }
        }}
        onContinueDerivation={(imageIds) => {
          gallery.showOnlyType("external")
          gallery.selectImages(imageIds)
          dispatchInteraction({ type: "wait-for-imported-selection", imageIds })
          notify("正在载入新导入的外部资产，随后打开衍生生成")
        }}
      />

      <GalleryTrashDrawer
        open={open && activeSurface.kind === "trash"}
        onOpenChange={(next) => dispatchInteraction(next
          ? { type: "open-trash" }
          : { type: "close-surface" })}
        projectId={projectId}
        adapter={adapter}
        notify={notify}
        onChanged={async () => {
          await refreshAfterMutation()
        }}
        presentation={workspace && initialSurface === "trash" ? "workspace" : "dialog"}
      />

      <GalleryBindingDialog
        open={open && Boolean(bindingSurface)}
        onOpenChange={(next) => {
          if (!next) dispatchInteraction({ type: "close-surface" })
        }}
        projectId={projectId}
        adapter={adapter}
        notify={notify}
        request={bindingSurface?.request ?? null}
        onChanged={refreshAfterMutation}
      />

    </>
  )
}
