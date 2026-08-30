import * as React from "react"
import {
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  ClipboardCopy,
  ImageOff,
  ImagePlus,
  LoaderCircle,
  Link2,
  RefreshCw,
  Sparkles,
  Trash2,
  Unlink,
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
  GALLERY_ORIGIN_LABELS,
  GALLERY_PROMPT_SOURCE_LABELS,
  GALLERY_REVIEW_LABELS,
} from "@/features/gallery/gallery-constants"
import type {
  GalleryAsset,
  GalleryImageDetail,
  GalleryImageGroupDetail,
  GalleryNotify,
  GalleryVersion,
} from "@/features/gallery/gallery-types"
import { cn } from "@/lib/utils"

const formatDateTime = (value: string) => new Intl.DateTimeFormat("zh-CN", {
  dateStyle: "medium",
  timeStyle: "short",
}).format(new Date(value))

type VersionGroup = {
  id: string
  label: string
  versions: GalleryVersion[]
  currentVersionId: string | null
}

const groupLabel = (version: GalleryVersion) => version.derivationTitle ?? "其他衍生图"

const groupId = (version: GalleryVersion) => version.derivationPresetId
    ? `preset:${version.derivationPresetId}`
    : `legacy:${version.outputPurpose}:${version.derivationTitle ?? "other"}`

const groupVersions = (
  versions: readonly GalleryVersion[],
  primaryGroup: GalleryImageGroupDetail,
): VersionGroup[] => {
  const byImageId = new Map(versions.map((version) => [version.imageId, version]))
  const primaryVersions = [primaryGroup.currentVersion, ...primaryGroup.historyVersions]
    .flatMap((member) => {
      const version = byImageId.get(member.imageId)
      return version ? [version] : []
    })
  const groups = new Map<string, VersionGroup>()
  for (const version of versions) {
    if (version.outputPurpose === "primary") continue
    const id = groupId(version)
    const existing = groups.get(id)
    if (existing) existing.versions.push(version)
    else groups.set(id, {
      id,
      label: groupLabel(version),
      versions: [version],
      currentVersionId: null,
    })
  }
  return [{
    id: primaryGroup.groupId,
    label: "资产主图",
    versions: primaryVersions,
    currentVersionId: primaryGroup.currentVersionId,
  }, ...[...groups.values()].sort((left, right) => left.label.localeCompare(right.label, "zh-CN"))]
}

function VersionBadge({ version }: { version: GalleryVersion }) {
  const variant = version.reviewStatus === "pending"
    ? "info"
    : version.reviewStatus === "current" ? "success" : "muted"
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
        <Button variant="outline" size="sm" onClick={() => void copy()} disabled={!detail?.promptAvailable || loading}>
          <ClipboardCopy />一键复制
        </Button>
      </div>
      {!version.promptAvailable ? (
        <div className="rounded-lg border bg-muted/25 px-3 py-4 text-xs text-muted-foreground">这个版本没有可恢复的提示词。</div>
      ) : loading && !detail ? (
        <div className="space-y-2 rounded-lg border p-3" aria-label="正在读取完整提示词">
          <Skeleton className="h-3 w-full" /><Skeleton className="h-3 w-5/6" /><Skeleton className="h-3 w-2/3" />
        </div>
      ) : error ? (
        <div role="alert" className="rounded-lg border border-destructive/35 bg-destructive/8 p-3 text-xs">
          <p>{error}</p><Button variant="outline" size="sm" className="mt-2" onClick={load}><RefreshCw />重试</Button>
        </div>
      ) : detail ? (
        <>
          <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-lg border bg-muted/20 p-3 font-sans text-[11px] leading-relaxed">{detail.prompt}</pre>
          {detail.promptLineage && <details className="rounded-lg border bg-muted/10 p-3 text-[11px]">
            <summary className="cursor-pointer font-medium">查看 Prompt 重绘底稿、提交文本与差异</summary>
            <div className="mt-3 space-y-3">
              <p className="text-muted-foreground">
                {detail.promptLineage.source === "historical_prompt"
                  ? "来源：可信历史实际 Prompt"
                  : "来源：SDK 根据历史源图重新构筑"}
                {` · ImageGen 实际引用 ${detail.promptLineage.referenceImageIds.length} 张补充参考图`}
              </p>
              <div><h4 className="mb-1 font-medium">历史文字底稿</h4><pre className="max-h-40 overflow-auto whitespace-pre-wrap rounded border p-2">{detail.promptLineage.basePrompt || "无可信历史 Prompt；本次由 SDK 看图重构。"}</pre></div>
              <div><h4 className="mb-1 font-medium">SDK 最终提交 Prompt</h4><pre className="max-h-56 overflow-auto whitespace-pre-wrap rounded border p-2">{detail.promptLineage.submittedPrompt}</pre></div>
              <div><h4 className="mb-1 font-medium">文本差异</h4><pre className="max-h-40 overflow-auto whitespace-pre-wrap rounded border p-2">{detail.promptLineage.diff || "未提供文字差异摘要"}</pre></div>
              <div><h4 className="mb-1 font-medium">ImageGen 实际 revised_prompt</h4><pre className="max-h-56 overflow-auto whitespace-pre-wrap rounded border p-2">{detail.promptLineage.usedPrompt}</pre></div>
            </div>
          </details>}
        </>
      ) : <p className="rounded-lg border p-3 text-xs text-muted-foreground">正在准备提示词详情…</p>}
    </section>
  )
}

export function GalleryLightbox({
  open,
  onOpenChange,
  asset,
  primaryGroup,
  imageGroupLoading,
  imageGroupError,
  retryImageGroup,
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
  onRevise,
  onDelete,
  onImportVersion,
  onBindExternal,
  onChooseExternal,
  onUnbindExternal,
  updatingImageId,
  notify,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  asset: GalleryAsset | null
  primaryGroup: GalleryImageGroupDetail | null
  imageGroupLoading: boolean
  imageGroupError: string
  retryImageGroup: () => void | Promise<unknown>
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
  onRevise: (asset: GalleryAsset, imageId: string) => void
  onDelete: (asset: GalleryAsset, imageId: string, scope: "branch" | "asset") => void
  onImportVersion: (asset: GalleryAsset) => void
  onBindExternal: (asset: GalleryAsset) => void
  onChooseExternal: (asset: GalleryAsset) => void
  onUnbindExternal: (externalAssetId: string) => void
  updatingImageId: string | null
  notify: GalleryNotify
}) {
  const [view, setView] = React.useState<"group" | "detail">("group")
  const [selectedImageId, setSelectedImageId] = React.useState<string | null>(null)
  const [imageFailed, setImageFailed] = React.useState(false)
  const versions = React.useMemo(() => [...(asset?.versions ?? [])], [asset?.versions])
  const groups = React.useMemo(
    () => primaryGroup ? groupVersions(versions, primaryGroup) : [],
    [primaryGroup, versions],
  )
  const selectedVersion = versions.find((version) => version.imageId === selectedImageId)
    ?? versions.find((version) => version.imageId === primaryGroup?.currentVersionId)
    ?? null
  const activeGroup = groups.find((group) => group.versions.some(
    (version) => version.imageId === selectedVersion?.imageId,
  )) ?? groups[0] ?? null
  const versionIndex = Math.max(0, activeGroup?.versions.findIndex((version) => version.imageId === selectedVersion?.imageId) ?? 0)

  React.useEffect(() => {
    if (open && asset && primaryGroup) {
      setView(groups.length > 1 ? "group" : "detail")
      setSelectedImageId(primaryGroup.currentVersionId)
    }
    else {
      setView("group")
      setSelectedImageId(null)
    }
  }, [asset?.assetId, groups.length, open, primaryGroup?.currentVersionId])

  React.useEffect(() => {
    setImageFailed(false)
    if (selectedVersion) void loadImageDetail(selectedVersion.imageId)
  }, [loadImageDetail, selectedVersion?.imageId])

  const moveVersion = React.useCallback((offset: number) => {
    if (!activeGroup?.versions.length) return
    const nextIndex = (versionIndex + offset + activeGroup.versions.length) % activeGroup.versions.length
    setSelectedImageId(activeGroup.versions[nextIndex]!.imageId)
  }, [activeGroup, versionIndex])

  React.useEffect(() => {
    if (!open || (activeGroup?.versions.length ?? 0) < 2) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return
      if (event.target instanceof HTMLElement && event.target.closest("input, textarea, select")) return
      event.preventDefault()
      moveVersion(event.key === "ArrowLeft" ? -1 : 1)
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [activeGroup?.versions.length, moveVersion, open])

  if (!asset) return null
  if (!primaryGroup || !selectedVersion || !activeGroup) {
    return (
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{asset.assetName}</DialogTitle>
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
  const detail = detailsByImageId.get(selectedVersion.imageId)
  const detailLoading = detailLoadingIds.has(selectedVersion.imageId)
  const detailError = detailErrors.get(selectedVersion.imageId)
  const hasIntegrityFailure = selectedVersion.integrityStatus !== "available"
  const hasLineageFailure = !["root", "ok"].includes(selectedVersion.lineageStatus)

  if (view === "group") {
    return (
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="grid max-h-[min(92dvh,48rem)] max-w-[min(94vw,58rem)] grid-rows-[auto_minmax(0,1fr)] gap-0 overflow-hidden p-0 sm:p-0">
          <DialogHeader className="border-b px-5 py-4 sm:px-6">
            <div className="flex flex-wrap items-center gap-2">
              <DialogTitle>{asset.assetName}</DialogTitle>
              <Badge variant="outline" className="font-mono">{asset.assetId}</Badge>
            </div>
            <DialogDescription className="sr-only">选择要查看的图片。</DialogDescription>
          </DialogHeader>
          <ScrollArea className="min-h-0">
            <div className="columns-2 gap-2 p-3 sm:columns-3 sm:p-4">
              {groups.map((group) => {
                const cover = group.currentVersionId
                  ? group.versions.find((version) => version.imageId === group.currentVersionId)
                  : group.versions[0]
                if (!cover) return null
                return (
                  <button
                    type="button"
                    key={group.id}
                    className="group mb-2 block w-full break-inside-avoid overflow-hidden rounded-lg bg-transparent text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                    onClick={() => {
                      setSelectedImageId(cover.imageId)
                      setView("detail")
                    }}
                    aria-label={`查看${group.label}`}
                  >
                    <span className="relative block overflow-hidden">
                      <img
                        src={thumbnailUrl(cover.imageId)}
                        alt={`${asset.assetName}，${group.label}`}
                        className="block h-auto w-full transition-[filter,transform] duration-200 group-hover:scale-[1.01] group-hover:brightness-95"
                      />
                    </span>
                  </button>
                )
              })}
            </div>
          </ScrollArea>
        </DialogContent>
      </Dialog>
    )
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next) return
        if (groups.length > 1) setView("group")
        else onOpenChange(false)
      }}
    >
      <DialogContent className="grid h-[min(96dvh,64rem)] max-w-[min(98vw,96rem)] grid-rows-[auto_minmax(0,1fr)] gap-0 overflow-hidden p-0 sm:p-0">
        <DialogHeader className="border-b px-5 py-4 sm:px-6">
          <div className="flex flex-wrap items-center gap-2">
            {groups.length > 1 && (
              <Button variant="ghost" size="sm" className="-ml-2" onClick={() => setView("group")}>
                <ArrowLeft />图片组
              </Button>
            )}
            <DialogTitle>{asset.assetName}</DialogTitle>
            <Badge variant="outline" className="font-mono">{asset.assetId}</Badge>
            <VersionBadge version={selectedVersion} />
            {hasIntegrityFailure && <Badge variant="destructive">{GALLERY_INTEGRITY_LABELS[selectedVersion.integrityStatus]}</Badge>}
            {hasLineageFailure && <Badge variant="warning">{GALLERY_LINEAGE_LABELS[selectedVersion.lineageStatus]}</Badge>}
          </div>
          <DialogDescription>
            {activeGroup.versions.length} 个版本 · {formatDateTime(selectedVersion.createdAt)}
          </DialogDescription>
        </DialogHeader>

        <div className="grid min-h-0 grid-rows-[minmax(16rem,55%)_minmax(0,45%)] overflow-hidden md:grid-cols-[minmax(0,1fr)_20rem] md:grid-rows-1 xl:grid-cols-[minmax(0,1fr)_23rem]">
          <section className="grid min-h-0 grid-rows-[minmax(0,1fr)_auto_auto] bg-neutral-950" aria-label="大图与历史版本">
            <div className="relative min-h-0 overflow-hidden">
              {hasIntegrityFailure || imageFailed ? (
                <div className="absolute inset-4 grid place-items-center text-center text-sm text-neutral-400">
                  <div><ImageOff className="mx-auto mb-2 size-10" />{hasIntegrityFailure ? GALLERY_INTEGRITY_LABELS[selectedVersion.integrityStatus] : "图片读取失败"}</div>
                </div>
              ) : (
                <div className="absolute inset-4">
                  <img key={selectedVersion.imageId} src={imageUrl(selectedVersion.imageId)} alt={`${asset.assetName}，${activeGroup.label}版本`} loading="eager" decoding="async" className="size-full object-contain drop-shadow-2xl" onError={() => setImageFailed(true)} />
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
                    <button type="button" aria-current={version.imageId === selectedVersion.imageId ? "true" : undefined} onClick={() => setSelectedImageId(version.imageId)} className={cn("relative h-16 w-20 overflow-hidden rounded-md border-2 border-transparent bg-neutral-900 transition-[border-color,opacity] hover:opacity-100 focus-visible:ring-2 focus-visible:ring-white", version.imageId === selectedVersion.imageId ? "border-primary opacity-100" : "opacity-65")}>
                      <img src={thumbnailUrl(version.imageId)} alt={`${activeGroup.label}版本缩略图`} loading="lazy" decoding="async" className="size-full object-cover" />
                      {version.reviewStatus === "current" && <span className="absolute right-1 bottom-1 rounded bg-black/75 px-1 text-[9px] text-white">当前</span>}
                      {(version.integrityStatus !== "available" || !["root", "ok"].includes(version.lineageStatus)) && <span className="absolute top-1 right-1 size-2 rounded-full bg-destructive" aria-label="版本完整性异常" />}
                    </button>
                  </li>
                ))}
                {(hasMoreVersions || versionsLoading) && <li className="grid h-16 w-24 place-items-center"><Button variant="secondary" size="sm" disabled={versionsLoading} onClick={() => void loadMoreVersions()}>{versionsLoading && <LoaderCircle className="animate-spin" />}加载更早版本</Button></li>}
              </ol>
              {versionError && <p role="alert" className="mt-1 text-[10px] text-red-300">{versionError}</p>}
            </div>
          </section>

          <ScrollArea className="min-h-0 min-w-0 border-t bg-background md:border-t-0 md:border-l">
            <div className="space-y-5 p-5">
              <section className="space-y-2 text-xs" aria-labelledby="gallery-version-info-heading">
                <h3 id="gallery-version-info-heading" className="font-semibold">版本信息</h3>
                <dl className="grid grid-cols-[5rem_minmax(0,1fr)] gap-x-2 gap-y-2 rounded-lg border bg-muted/15 p-3">
                  <dt className="text-muted-foreground">图片来源</dt><dd>{GALLERY_ORIGIN_LABELS[selectedVersion.originKind]}</dd>
                  <dt className="text-muted-foreground">处理后端</dt><dd>{GALLERY_BACKEND_LABELS[selectedVersion.backend]}</dd>
                  {selectedVersion.sourceName && <><dt className="text-muted-foreground">原始文件名</dt><dd className="break-all">{selectedVersion.sourceName}</dd></>}
                  <dt className="text-muted-foreground">生成时间</dt><dd>{formatDateTime(selectedVersion.createdAt)}</dd>
                  <dt className="text-muted-foreground">版本状态</dt><dd><VersionBadge version={selectedVersion} /></dd>
                  <dt className="text-muted-foreground">图片完整性</dt><dd>{GALLERY_INTEGRITY_LABELS[selectedVersion.integrityStatus]}</dd>
                  <dt className="text-muted-foreground">版本链</dt><dd>{GALLERY_LINEAGE_LABELS[selectedVersion.lineageStatus]}</dd>
                  <dt className="text-muted-foreground">图片编号</dt><dd className="break-all font-mono text-[10px]">{selectedVersion.imageId}</dd>
                </dl>
              </section>

              {detail?.revisionInstruction && <section className="space-y-2" aria-labelledby="gallery-revision-instruction-heading"><h3 id="gallery-revision-instruction-heading" className="text-xs font-semibold">本次修改要求</h3><p className="whitespace-pre-wrap rounded-lg border border-warning/25 bg-warning/8 p-3 text-[11px] leading-relaxed">{detail.revisionInstruction}</p></section>}

              <PromptPanel version={selectedVersion} detail={detail} loading={detailLoading} error={detailError} load={() => void loadImageDetail(selectedVersion.imageId)} notify={notify} />

              <div className="grid gap-2">
                {asset.assetType !== "external" && (
                  <Button variant="outline" className="w-full" onClick={() => onImportVersion(asset)}>
                    <ImagePlus />从本地导入版本
                  </Button>
                )}
                {asset.assetType === "external" && (
                  <Button variant="outline" className="w-full" onClick={() => onBindExternal(asset)}>
                    <Link2 />绑定项目资产
                  </Button>
                )}
                {asset.assetType !== "external" && (
                  <Button variant="outline" className="w-full" onClick={() => onChooseExternal(asset)}>
                    <Link2 />从外部资产中选择
                  </Button>
                )}
                {selectedVersion.binding && selectedVersion.storageAssetId?.startsWith("external-") && (
                  <Button variant="outline" className="w-full" onClick={() => onUnbindExternal(selectedVersion.storageAssetId!)}>
                    <Unlink />解除这条外部版本链的绑定
                  </Button>
                )}
                <Button variant="outline" className="w-full" onClick={() => onRevise(asset, selectedVersion.imageId)}>
                  <Sparkles />返修这张
                </Button>
                {selectedVersion.outputPurpose === "primary" && (
                  <Button className="w-full" onClick={() => void onSetCurrent(asset, selectedVersion.imageId)} disabled={selectedVersion.imageId === asset.currentImageId || updatingImageId !== null}>
                    {updatingImageId === selectedVersion.imageId && <LoaderCircle className="animate-spin" />}
                    {selectedVersion.imageId === asset.currentImageId ? "这是图库当前主图" : "设为当前主图"}
                  </Button>
                )}
                <Button variant="outline" className="w-full text-destructive hover:text-destructive" onClick={() => onDelete(asset, selectedVersion.imageId, "branch")}>
                  <Trash2 />删除此版本及其衍生
                </Button>
                <Button variant="destructive" className="w-full" onClick={() => onDelete(asset, selectedVersion.imageId, "asset")}>
                  <Trash2 />删除该资产全部图片
                </Button>
              </div>
              <p className="text-[10px] leading-relaxed text-muted-foreground">
                {selectedVersion.outputPurpose === "primary" ? "设置当前主图会同步安全的正式输出镜像；历史版本仍保留。" : "衍生结果独立归入对应功能分组，不会替换资产主图。"}
              </p>
            </div>
          </ScrollArea>
        </div>
      </DialogContent>
    </Dialog>
  )
}
