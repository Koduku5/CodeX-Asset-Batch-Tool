import * as React from "react"
import { GalleryReferenceDialog } from "./gallery-reference-dialog"
import { GalleryImageActions, type GalleryDeleteScope } from "./gallery-image-actions"
import { translateGalleryImageIdentity } from "./gallery-identity-translation.mjs"
import type { GalleryStyle } from './gallery-style-types'
import {
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  ClipboardCopy,
  ImageOff,
  ImagePlus,
  LoaderCircle,
  RefreshCw,
  Sparkles,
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
  GALLERY_INTEGRITY_LABELS,
  GALLERY_ORIGIN_LABELS,
  GALLERY_PROMPT_SOURCE_LABELS,
} from "@/features/gallery/gallery-constants"
import type {
  GalleryAsset,
  GalleryImageDetail,
  GalleryImageGroupDetail,
  GalleryImageGroupSummary,
  GalleryNotify,
  GalleryVersion,
} from "@/features/gallery/gallery-types"
import { GalleryProductGrid, galleryVersionGroups } from "./gallery-product-grid"
import { GalleryProgressiveImage } from "./gallery-progressive-image"
import type { ImageGroupHistoryState } from "./use-gallery-image-groups"
import { cn } from "@/lib/utils"

const formatDateTime = (value: string) => new Intl.DateTimeFormat("zh-CN", {
  dateStyle: "medium",
  timeStyle: "short",
}).format(new Date(value))

function PromptPanel({ version, detail, loading, error, load, notify }: {
  version: GalleryVersion; detail: GalleryImageDetail | undefined; loading: boolean
  error: string | undefined; load: () => void; notify: GalleryNotify
}) {
  const copy = async () => {
    if (!detail?.promptAvailable) return
    try { await navigator.clipboard.writeText(detail.prompt); notify("该版本的完整提示词已复制") }
    catch { notify("提示词复制失败", "error") }
  }
  const hasPrompt = detail?.promptAvailable ?? version.promptAvailable
  return <section aria-label="生成提示词" className="space-y-3 text-xs">
    <div className="flex items-center justify-between gap-2">
      <h3 className="text-sm font-semibold">生成提示词</h3>
      {detail?.promptAvailable && <Button variant="outline" size="sm" onClick={() => void copy()}><ClipboardCopy />复制完整提示词</Button>}
    </div>
    {hasPrompt && <p className="text-[10px] text-muted-foreground">{GALLERY_PROMPT_SOURCE_LABELS[detail?.promptSource ?? version.promptSource]}</p>}
    <div className="rounded-xl border bg-muted/10 p-3">
      {error ? <div role="alert"><p>{error}</p><Button variant="outline" size="sm" onClick={load}><RefreshCw />重试读取提示词</Button></div>
        : loading && !detail && hasPrompt ? <Skeleton className="h-40 w-full" aria-label="正在读取提示词" />
        : detail?.promptAvailable ? <pre tabIndex={0} aria-label="完整生成提示词" className="max-h-[55dvh] overflow-auto whitespace-pre-wrap break-words font-sans text-xs leading-7 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{detail.prompt}</pre>
        : hasPrompt ? <div><p className="text-muted-foreground">提示词尚未读取。</p><Button variant="outline" size="sm" onClick={load}><RefreshCw />读取提示词</Button></div>
        : <p className="leading-relaxed text-muted-foreground">{['external_import', 'historical_import'].includes(version.originKind) ? '这张导入图片未附带提示词。' : '该版本未记录生成提示词。'}</p>}
    </div>
  </section>
}

export function GalleryLightbox({
  style,
  open,
  onOpenChange,
  asset,
  bootstrapName,
  initialImageId,
  primaryGroup,
  imageGroups,
  organized,
  imageGroupLoading,
  imageGroupError,
  retryImageGroup,
  imageUrl,
  previewUrl,
  thumbnailUrl,
  groupDetailLoadingIds,
  groupDetailErrors,
  groupHistories,
  loadImageGroupDetail,
  loadMoreImageGroupHistory,
  refreshImageGroupHistory,
  detailsByImageId,
  detailLoadingIds,
  detailErrors,
  loadImageDetail,
  onSetCurrent,
  onRevise,
  onDerive,
  onDelete,
  onImportVersion,
  onBindExternal,
  onChooseExternal,
  onUnbindExternal,
  updatingImageId,
  notify,
}: {
  style?: GalleryStyle
  open: boolean
  onOpenChange: (open: boolean) => void
  asset: GalleryAsset | null
  bootstrapName: string
  initialImageId: string | null
  primaryGroup: GalleryImageGroupDetail | GalleryImageGroupSummary | null
  imageGroups: readonly (GalleryImageGroupDetail | GalleryImageGroupSummary)[]
  organized: boolean
  imageGroupLoading: boolean
  imageGroupError: string
  retryImageGroup: () => void | Promise<unknown>
  imageUrl: (imageId: string) => string
  previewUrl: (imageId: string) => string
  thumbnailUrl: (imageId: string) => string
  groupDetailLoadingIds: ReadonlySet<string>
  groupDetailErrors: ReadonlyMap<string, string>
  groupHistories: ReadonlyMap<string, ImageGroupHistoryState>
  loadImageGroupDetail: (groupId: string) => void | Promise<unknown>
  loadMoreImageGroupHistory: (groupId: string) => void | Promise<unknown>
  refreshImageGroupHistory: (groupId: string) => void | Promise<unknown>
  detailsByImageId: ReadonlyMap<string, GalleryImageDetail>
  detailLoadingIds: ReadonlySet<string>
  detailErrors: ReadonlyMap<string, string>
  loadImageDetail: (imageId: string) => Promise<GalleryImageDetail | null>
  onSetCurrent: (asset: GalleryAsset, imageId: string) => Promise<boolean>
  onRevise: (asset: GalleryAsset, imageId: string) => void
  onDerive: (asset: GalleryAsset, imageId: string) => void
  onDelete: (asset: GalleryAsset, imageId: string, scope: GalleryDeleteScope) => void
  onImportVersion: (asset: GalleryAsset) => void
  onBindExternal: (externalAssetId: string) => void
  onChooseExternal: (asset: GalleryAsset) => void
  onUnbindExternal: (externalAssetId: string) => void
  updatingImageId: string | null
  notify: GalleryNotify
}) {
  const detailContentRef = React.useRef<HTMLDivElement>(null)
  const returnFocusRef = React.useRef<HTMLElement | null>(null)
  const pickedGroupRef = React.useRef<string | null>(null)
  const rememberFocus = () => {
    if (!returnFocusRef.current && document.activeElement instanceof HTMLElement && !detailContentRef.current?.contains(document.activeElement)) returnFocusRef.current = document.activeElement
  }
  const restoreFocus = (event: Event) => {
    event.preventDefault()
    const target = returnFocusRef.current
    returnFocusRef.current = null
    if (target?.isConnected) target.focus()
  }
  const [view, setView] = React.useState<"group" | "detail">(
    initialImageId ? "detail" : "group",
  )
  const [selectedImageId, setSelectedImageId] = React.useState<string | null>(initialImageId)
  const [referenceImageId, setReferenceImageId] = React.useState<string | null>(null)
  const versions = React.useMemo(() => [...(asset?.versions ?? [])], [asset?.versions])
  const groups = React.useMemo(
    () => primaryGroup ? galleryVersionGroups(versions, imageGroups) : [],
    [primaryGroup, imageGroups, versions],
  )
  const candidateVersion = versions.find((version) => version.imageId === selectedImageId)
    ?? versions.find((version) => version.imageId === primaryGroup?.currentVersionId)
    ?? null
  const activeGroup = groups.find((group) => group.versions.some(
    (version) => version.imageId === candidateVersion?.imageId,
  )) ?? groups[0] ?? null
  const selectedVersion = activeGroup?.versions.find((version) => version.imageId === candidateVersion?.imageId) ?? candidateVersion
  const versionIndex = Math.max(0, activeGroup?.versions.findIndex((version) => version.imageId === selectedVersion?.imageId) ?? 0)

  React.useEffect(() => {
    if (open && asset && primaryGroup) {
      setView(initialImageId ? "detail" : "group")
      setSelectedImageId(initialImageId ?? primaryGroup.currentVersionId)
    }
    else {
      setView("group")
      setSelectedImageId(null)
    }
  }, [asset?.assetId, initialImageId, open, Boolean(primaryGroup)])

  React.useEffect(() => {
    if (!open) return
    const frame = window.requestAnimationFrame(() => {
      const content = detailContentRef.current
      const cards = [...(content?.querySelectorAll<HTMLButtonElement>('[data-product-id]') ?? [])]
      const target = view === "detail" ? content?.querySelector<HTMLButtonElement>('[aria-label="返回造型图片"]')
        : cards.find((button) => button.dataset.productId === pickedGroupRef.current) ?? cards[0]
      target?.focus()
    })
    return () => window.cancelAnimationFrame(frame)
  }, [open, view, Boolean(primaryGroup)])

  const moveVersion = React.useCallback((offset: number) => {
    if (!activeGroup?.versions.length) return
    const nextIndex = (versionIndex + offset + activeGroup.versions.length) % activeGroup.versions.length
    setSelectedImageId(activeGroup.versions[nextIndex]!.imageId)
  }, [activeGroup, versionIndex])

  React.useEffect(() => {
    if (!open || view !== "detail" || referenceImageId || (activeGroup?.versions.length ?? 0) < 2) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return
      if (event.target instanceof HTMLElement && event.target.closest("input, textarea, select, button, summary, [role=menu]")) return
      event.preventDefault()
      moveVersion(event.key === "ArrowLeft" ? -1 : 1)
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [activeGroup?.versions.length, moveVersion, open, referenceImageId, view])

  if (!asset && initialImageId) {
    return <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent ref={detailContentRef} onOpenAutoFocus={rememberFocus} onCloseAutoFocus={restoreFocus} className="studio-control-theme studio-workspace-theme dark grid h-[min(96dvh,64rem)] max-w-[min(98vw,96rem)] grid-rows-[auto_minmax(0,1fr)] gap-0 overflow-hidden p-0 sm:p-0">
        <DialogHeader className="border-b px-4 py-3 sm:px-5">
          <DialogTitle className="min-w-0 break-words text-base">{bootstrapName}</DialogTitle>
          <DialogDescription className="sr-only">正在读取图片组摘要与当前版本。</DialogDescription>
        </DialogHeader>
        <div className="relative min-h-0 bg-neutral-950 p-4">
          <GalleryProgressiveImage
            key={initialImageId}
            imageId={initialImageId}
            alt={`${bootstrapName} 当前图片`}
            thumbnailUrl={thumbnailUrl(initialImageId)}
            previewUrl={previewUrl(initialImageId)}
            originalUrl={imageUrl(initialImageId)}
          />
          {imageGroupError && <p role="alert" className="absolute right-4 bottom-4 rounded bg-black/80 px-3 py-2 text-xs text-red-200">{imageGroupError}</p>}
        </div>
      </DialogContent>
    </Dialog>
  }
  if (!asset) return null
  if (!primaryGroup || !selectedVersion || !activeGroup) {
    return (
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent ref={detailContentRef} onOpenAutoFocus={rememberFocus} onCloseAutoFocus={restoreFocus} className="studio-control-theme studio-workspace-theme dark max-w-md">
          <DialogHeader>
            <DialogTitle className="min-w-0 break-words">{asset.assetName}</DialogTitle>
            <DialogDescription>
              {imageGroupLoading ? "正在读取主图组与当前版本…" : imageGroupError || "主图组尚未就绪"}
            </DialogDescription>
          </DialogHeader>
          {!imageGroupLoading && (
            <Button variant="outline" onClick={() => void retryImageGroup()}>
              <RefreshCw />重试
            </Button>
          )}
        </DialogContent>
      </Dialog>
    )
  }
  const imageIdentity = translateGalleryImageIdentity(style, asset, selectedVersion)
  const detail = detailsByImageId.get(selectedVersion.imageId)
  const detailLoading = detailLoadingIds.has(selectedVersion.imageId)
  const detailError = detailErrors.get(selectedVersion.imageId)
  const hasIntegrityFailure = selectedVersion.integrityStatus !== "available"
  const hasLineageFailure = !["root", "ok"].includes(selectedVersion.lineageStatus)
  const copySelectedPrompt = async () => {
    if (!detail?.promptAvailable) return
    try {
      await navigator.clipboard.writeText(detail.prompt)
      notify("该版本的完整提示词已复制")
    } catch { notify("提示词复制失败", "error") }
  }
  const isCurrent = selectedVersion.imageId === activeGroup.currentVersionId
  const sourceId = selectedVersion.sourceImageId ?? activeGroup.sourceImageId
  const sourceVersion = versions.find((version) => version.imageId === sourceId)
  const canUseImage = !hasIntegrityFailure
  const activeHistory = groupHistories.get(activeGroup.id)

  if (view === "group") {
    return (
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent ref={detailContentRef} onOpenAutoFocus={rememberFocus} onCloseAutoFocus={restoreFocus} className="studio-control-theme studio-workspace-theme studio-workspace-backdrop gallery-group-dialog dark grid h-[90dvh] max-h-[90dvh] max-w-[94vw] grid-rows-[auto_minmax(0,1fr)] gap-0 overflow-hidden p-0 sm:p-0">
          <DialogHeader className="border-b px-5 py-4 sm:px-6">
            <div className="flex flex-wrap items-center gap-2">
              <DialogTitle className="min-w-0 break-words">{asset.assetName}</DialogTitle>
              {imageIdentity.displayFormalAssetId && <span className="break-all font-mono text-xs text-muted-foreground">{imageIdentity.displayFormalAssetId}</span>}
            </div>
            <DialogDescription className="sr-only">选择要查看的图片。</DialogDescription>
          </DialogHeader>
          <ScrollArea className="min-h-0">
            <GalleryProductGrid groups={groups} organized={organized} thumbnailUrl={thumbnailUrl} onPick={(imageId) => {
              pickedGroupRef.current = groups.find((group) => group.currentVersionId === imageId)?.id ?? null
              setSelectedImageId(imageId)
              setView("detail")
            }} />
          </ScrollArea>
        </DialogContent>
      </Dialog>
    )
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => { if (!referenceImageId) onOpenChange(next) }}
    >
      <DialogContent ref={detailContentRef} onOpenAutoFocus={rememberFocus} onCloseAutoFocus={restoreFocus} onEscapeKeyDown={(event) => {
        event.preventDefault()
        if (referenceImageId) { setReferenceImageId(null); return }
        const focusedDisclosure = document.activeElement?.closest<HTMLDetailsElement>("details[open]")
        const expanded = focusedDisclosure ?? detailContentRef.current?.querySelector<HTMLDetailsElement>("details[open]")
        if (expanded) { expanded.open = false; expanded.querySelector("summary")?.focus(); return }
        setView("group")
      }} className="studio-control-theme studio-workspace-theme dark grid h-[min(96dvh,64rem)] max-w-[min(98vw,96rem)] grid-rows-[auto_minmax(0,1fr)] gap-0 overflow-hidden p-0 sm:p-0">
        <DialogHeader className="border-b px-4 py-3 sm:px-5">
          <div className="flex min-w-0 items-center gap-3">
            <Button variant="ghost" size="icon" className="shrink-0" aria-label="返回造型图片" onClick={() => setView("group")}><ArrowLeft /></Button>
            <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
              <DialogTitle className="min-w-0 break-words text-base">{asset.assetName}</DialogTitle>
              {imageIdentity.displayFormalAssetId && <span className="break-all font-mono text-xs text-muted-foreground">{imageIdentity.displayFormalAssetId}</span>}
            </div>
            <Button variant="outline" size="sm" className="ml-auto mr-8 shrink-0" onClick={() => detail?.promptAvailable ? void copySelectedPrompt() : void loadImageDetail(selectedVersion.imageId)} disabled={detailLoading || (detail ? !detail.promptAvailable : !detailError && !selectedVersion.promptAvailable)} title={detailError || (detail ? detail.promptAvailable ? "复制当前版本的完整生成提示词" : "该版本未记录生成提示词" : "先读取当前版本的生成提示词")}>{detail?.promptAvailable ? <ClipboardCopy /> : <RefreshCw />}{detailLoading ? "读取提示词…" : detailError ? "重试读取提示词" : detail?.promptAvailable ? "复制提示词" : detail ? "未记录提示词" : "读取提示词"}</Button>
          </div>
          <DialogDescription className="sr-only">查看图片、切换历史版本或返修当前选中的图片。</DialogDescription>
        </DialogHeader>

        <div className="grid min-h-0 grid-rows-[minmax(12rem,55%)_minmax(0,45%)] overflow-hidden md:grid-cols-[minmax(0,1fr)_19rem] md:grid-rows-1 xl:grid-cols-[minmax(0,1fr)_23rem]">
          <section className="grid min-h-0 grid-rows-[minmax(0,1fr)_auto_auto] bg-neutral-950" aria-label="大图与历史版本">
            <div className="relative min-h-0 overflow-hidden">
              {hasIntegrityFailure ? (
                <div className="absolute inset-4 grid place-items-center text-center text-sm text-neutral-400">
                  <div><ImageOff className="mx-auto mb-2 size-10" />{GALLERY_INTEGRITY_LABELS[selectedVersion.integrityStatus]}</div>
                </div>
              ) : (
                <div className="absolute inset-4">
                  <GalleryProgressiveImage
                    key={selectedVersion.imageId}
                    imageId={selectedVersion.imageId}
                    alt={`${asset.assetName}，${activeGroup.label}版本`}
                    thumbnailUrl={thumbnailUrl(selectedVersion.imageId)}
                    previewUrl={previewUrl(selectedVersion.imageId)}
                    originalUrl={imageUrl(selectedVersion.imageId)}
                    onThumbnailReady={() => void loadImageGroupDetail(activeGroup.id)}
                  />
                </div>
              )}
            </div>

            {activeGroup.versions.length > 1 && (
              <div className="flex items-center justify-center gap-3 border-t border-white/12 bg-black/70 px-3 py-2">
                <Button variant="secondary" size="sm" onClick={() => moveVersion(-1)}><ChevronLeft />上一版本</Button>
                <span className="min-w-14 text-center text-xs text-neutral-300">{versionIndex + 1} / {activeGroup.versions.length}</span>
                <Button variant="secondary" size="sm" onClick={() => moveVersion(1)}>下一版本<ChevronRight /></Button>
              </div>
            )}

            <div className="overflow-x-auto border-t border-white/12 bg-black/70 px-3 py-2">
              <ol className="flex min-w-max items-center gap-2" aria-label={`${activeGroup.label}版本时间线`}>
                {activeGroup.versions.map((version) => (
                  <li key={version.imageId}>
                    <button type="button" aria-label={`查看${activeGroup.label}第 ${activeGroup.versions.indexOf(version) + 1} 版，${formatDateTime(version.createdAt)}`} aria-current={version.imageId === selectedVersion.imageId ? "true" : undefined} onClick={() => setSelectedImageId(version.imageId)} className={cn("relative h-16 w-20 overflow-hidden rounded-md border-2 border-transparent bg-neutral-900 transition-[border-color,opacity] hover:opacity-100 focus-visible:ring-2 focus-visible:ring-white", version.imageId === selectedVersion.imageId ? "border-primary opacity-100" : "opacity-65")}>
                      <img src={thumbnailUrl(version.imageId)} alt={`${activeGroup.label}版本缩略图`} loading="lazy" decoding="async" className="size-full object-cover" />
                      {version.reviewStatus === "current" && !isCurrent && <span className="absolute right-1 bottom-1 rounded bg-black/75 px-1 text-[9px] text-white">当前</span>}
                      {(version.integrityStatus !== "available" || !["root", "ok"].includes(version.lineageStatus)) && <span className="absolute top-1 right-1 size-2 rounded-full bg-destructive" aria-label="版本完整性异常" />}
                    </button>
                  </li>
                ))}
                {(activeHistory?.nextOffset !== null && activeHistory?.nextOffset !== undefined || groupDetailLoadingIds.has(activeGroup.id)) && <li className="grid h-16 w-24 place-items-center"><Button variant="secondary" size="sm" disabled={activeHistory?.loading || groupDetailLoadingIds.has(activeGroup.id)} onClick={() => void loadMoreImageGroupHistory(activeGroup.id)}>{(activeHistory?.loading || groupDetailLoadingIds.has(activeGroup.id)) && <LoaderCircle className="animate-spin" />}{groupDetailLoadingIds.has(activeGroup.id) ? "读取历史…" : "加载更早版本"}</Button></li>}
              </ol>
              {activeHistory?.stale && <div role="status" className="mt-1 flex items-center gap-2 text-[10px] text-amber-200"><span>浏览期间出现了新版本，请刷新历史后继续。</span><Button variant="secondary" size="sm" onClick={() => void refreshImageGroupHistory(activeGroup.id)}>刷新历史</Button></div>}
              {groupDetailErrors.get(activeGroup.id) && <p role="alert" className="mt-1 text-[10px] text-red-300">{groupDetailErrors.get(activeGroup.id)}</p>}
            </div>
          </section>

          <aside className="flex min-h-0 min-w-0 flex-col border-t bg-background md:border-t-0 md:border-l" aria-label="图片操作与说明">
            <div className="shrink-0 space-y-3 border-b p-3 sm:p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-medium">{activeGroup.label}</h2>
                {isCurrent && <Badge variant="success">已采用</Badge>}
              </div>
              <p className="text-[11px] text-muted-foreground">{formatDateTime(selectedVersion.createdAt)} · 第 {versionIndex + 1} / {activeGroup.versions.length} 版</p>
              <div className="flex flex-wrap gap-2">
                <Button variant="outline" size="sm" onClick={() => onRevise(asset, selectedVersion.imageId)} disabled={!canUseImage}><Sparkles />返修这张</Button>
                {!isCurrent && canUseImage && <Button size="sm" onClick={() => void onSetCurrent(asset, selectedVersion.imageId)} disabled={updatingImageId !== null}>
                  {updatingImageId === selectedVersion.imageId && <LoaderCircle className="animate-spin" />}
                  {selectedVersion.outputPurpose === "primary" ? "采用为主图" : "采用此版本"}
                </Button>}
                {selectedVersion.outputPurpose === 'primary' && selectedVersion.imageId === asset.currentImageId && <Button variant="outline" size="sm" onClick={() => onDerive(asset, selectedVersion.imageId)} disabled={!canUseImage}><ImagePlus />应用预设</Button>}
              </div>
            </div>
            <ScrollArea className="min-h-0 flex-1">
              <div className="space-y-3 p-3 sm:p-4">
                {hasIntegrityFailure && <p role="alert" className="rounded-lg border border-destructive/30 p-3 text-xs text-destructive">{GALLERY_INTEGRITY_LABELS[selectedVersion.integrityStatus]}，暂时无法采用或返修。可以重新导入有效图片。</p>}
                {hasLineageFailure && <p role="alert" className="rounded-lg border border-warning/30 p-3 text-xs text-muted-foreground">这张图片的来源记录不完整或存在关联异常。可查看有效图片；删除后续返修时请核对删除范围。</p>}
                {selectedVersion.outputPurpose !== "primary" && <p className="text-[11px] leading-relaxed text-muted-foreground">采用仅更新这份{activeGroup.label}，不会替换造型主图。</p>}
                {detail?.revisionInstruction && <details className="rounded-xl border bg-muted/10 text-xs"><summary className="cursor-pointer p-3 font-medium">本次修改意见</summary><p className="whitespace-pre-wrap border-t p-3 leading-relaxed">{detail.revisionInstruction}</p></details>}
                <PromptPanel version={selectedVersion} detail={detail} loading={detailLoading} error={detailError} load={() => void loadImageDetail(selectedVersion.imageId)} notify={notify} />
                <details className="rounded-xl border bg-muted/10 text-xs">
                  <summary className="cursor-pointer p-3 font-medium">图片来源</summary>
                  <div className="space-y-2 border-t p-3 text-muted-foreground">
                    <p>{GALLERY_ORIGIN_LABELS[selectedVersion.originKind]}</p>
                    {selectedVersion.sourceName && <p className="break-all">原文件：{selectedVersion.sourceName}</p>}
                    {imageIdentity.displayedImageSource && <p>当前图片接自：{imageIdentity.displayedImageSource.projectId} · 图片 {imageIdentity.displayedImageSource.imageId.slice(-8)}</p>}
                    {sourceId && <Button variant="outline" size="sm" onClick={() => {
                      if (sourceVersion) setSelectedImageId(sourceId)
                      else setReferenceImageId(sourceId)
                    }}>查看制作来源图片</Button>}
                  </div>
                </details>
                <GalleryImageActions asset={asset} version={selectedVersion} identity={imageIdentity} onDelete={onDelete} onImportVersion={onImportVersion} onBindExternal={onBindExternal} onChooseExternal={onChooseExternal} onUnbindExternal={onUnbindExternal} />
              </div>
            </ScrollArea>
          </aside>
        </div>
      </DialogContent>
      <GalleryReferenceDialog imageId={referenceImageId} imageUrl={imageUrl} onClose={() => setReferenceImageId(null)} />
    </Dialog>
  )
}
