import * as React from "react"
import { Clock3, ImageOff, Maximize2 } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Checkbox } from "@/components/ui/checkbox"
import { Skeleton } from "@/components/ui/skeleton"
import {
  GALLERY_ASSET_LABELS,
  GALLERY_INTEGRITY_LABELS,
  GALLERY_LINEAGE_LABELS,
} from "@/features/gallery/gallery-constants"
import type { GalleryAsset } from "@/features/gallery/gallery-types"
import { currentVersionOf } from "@/features/gallery/gallery-types"
import { cn } from "@/lib/utils"

function GalleryCard({
  asset,
  checked,
  imageUrl,
  onOpen,
  onCheckedChange,
}: {
  asset: GalleryAsset
  checked: boolean
  imageUrl: string
  onOpen: () => void
  onCheckedChange: (checked: boolean) => void
}) {
  const version = currentVersionOf(asset)
  const [loaded, setLoaded] = React.useState(false)
  const [failed, setFailed] = React.useState(false)
  const aspectRatio = version.width && version.height
    ? `${version.width} / ${version.height}`
    : "4 / 3"
  const diagnosticLabel = version.integrityStatus !== "available"
    ? GALLERY_INTEGRITY_LABELS[version.integrityStatus]
    : !["root", "ok"].includes(version.lineageStatus)
      ? GALLERY_LINEAGE_LABELS[version.lineageStatus]
      : null

  React.useEffect(() => {
    setLoaded(false)
    setFailed(false)
  }, [version.imageId])

  return (
    <article className={cn(
      "mb-4 inline-block w-full break-inside-avoid overflow-hidden rounded-xl border bg-card shadow-sm transition-[border-color,box-shadow,transform] hover:-translate-y-0.5 hover:shadow-panel",
      checked && "border-primary/65 ring-2 ring-primary/15",
    )} style={{ contentVisibility: "auto", containIntrinsicSize: "420px" }}>
      <div className="relative overflow-hidden bg-muted" style={{ aspectRatio }}>
        {!loaded && !failed && <Skeleton className="absolute inset-0 rounded-none" />}
        {failed ? (
          <div className="absolute inset-0 grid place-items-center text-muted-foreground">
            <span className="text-center text-xs"><ImageOff className="mx-auto mb-2 size-7" />图片读取失败</span>
          </div>
        ) : (
          <img
            src={imageUrl}
            alt={`${asset.assetName} 当前版本`}
            loading="lazy"
            decoding="async"
            width={version.width ?? undefined}
            height={version.height ?? undefined}
            className={cn(
              "absolute inset-0 size-full object-cover transition-[opacity,transform] duration-200",
              loaded ? "opacity-100" : "opacity-0",
            )}
            onLoad={() => setLoaded(true)}
            onError={() => setFailed(true)}
          />
        )}
        <button
          type="button"
          className="group absolute inset-0 z-10 grid place-items-center bg-black/0 text-white transition-colors hover:bg-black/18 focus-visible:bg-black/18"
          onClick={onOpen}
          aria-label={`查看 ${asset.assetName} 的大图和历史版本`}
        >
          <Maximize2 className="size-6 opacity-0 drop-shadow-md transition-opacity group-hover:opacity-100 hover:opacity-100 focus:opacity-100" />
        </button>
        <div className="absolute top-2 left-2 z-20 rounded-md bg-background/92 p-1 shadow-sm backdrop-blur-sm">
          <Checkbox
            checked={checked}
            onCheckedChange={(next) => onCheckedChange(next === true)}
            aria-label={`选择 ${asset.assetId} ${asset.assetName}`}
          />
        </div>
        {asset.pendingReviewCount > 0 && (
          <Badge variant="warning" className="absolute top-2 right-2 z-20 shadow-sm">
            {asset.pendingReviewCount} 个待审核版本
          </Badge>
        )}
        {diagnosticLabel && (
          <Badge variant="destructive" className="absolute right-2 bottom-2 z-20 shadow-sm">
            <ImageOff />{diagnosticLabel}
          </Badge>
        )}
      </div>
      <div className="space-y-2 p-3">
        <div className="flex min-w-0 items-start justify-between gap-2">
          <div className="min-w-0">
            <h3 className="truncate text-sm font-semibold" title={asset.assetName}>{asset.assetName}</h3>
            <p className="mt-0.5 truncate font-mono text-[10px] text-muted-foreground" title={asset.assetId}>{asset.assetId}</p>
          </div>
          <Badge variant="muted">{GALLERY_ASSET_LABELS[asset.assetType]}</Badge>
        </div>
        <div className="flex items-center justify-between gap-2 text-[10px] text-muted-foreground">
          <span>{asset.versionCount} 个版本</span>
          <time dateTime={version.createdAt} className="flex items-center gap-1">
            <Clock3 className="size-3" />
            {new Intl.DateTimeFormat("zh-CN", { month: "2-digit", day: "2-digit" }).format(new Date(version.createdAt))}
          </time>
        </div>
        {version.promptPreview && (
          <p className="line-clamp-2 text-[10px] leading-relaxed text-muted-foreground">{version.promptPreview}</p>
        )}
      </div>
    </article>
  )
}

export function GalleryGrid({
  assets,
  imageUrl,
  selectedImageIds,
  onOpen,
  onToggleSelection,
}: {
  assets: readonly GalleryAsset[]
  imageUrl: (imageId: string) => string
  selectedImageIds: ReadonlySet<string>
  onOpen: (assetId: string) => void
  onToggleSelection: (imageId: string, checked: boolean) => void
}) {
  return (
    <div className="columns-1 gap-4 sm:columns-2 lg:columns-3 xl:columns-4 2xl:columns-5" aria-label="项目资产图库">
      {assets.map((asset) => (
        <GalleryCard
          key={asset.assetId}
          asset={asset}
          checked={selectedImageIds.has(asset.currentImageId)}
          imageUrl={imageUrl(asset.currentImageId)}
          onOpen={() => onOpen(asset.assetId)}
          onCheckedChange={(checked) => onToggleSelection(asset.currentImageId, checked)}
        />
      ))}
    </div>
  )
}

export function GalleryGridSkeleton() {
  return (
    <div className="columns-1 gap-4 sm:columns-2 lg:columns-3 xl:columns-4 2xl:columns-5" aria-label="图库加载中">
      {[5 / 4, 3 / 4, 1, 4 / 5, 16 / 10, 7 / 8, 4 / 3, 3 / 5].map((ratio, index) => (
        <div key={index} className="mb-4 inline-block w-full break-inside-avoid overflow-hidden rounded-xl border bg-card p-2">
          <Skeleton className="w-full" style={{ aspectRatio: ratio }} />
          <Skeleton className="mt-3 h-4 w-2/3" />
          <Skeleton className="mt-2 h-3 w-1/3" />
        </div>
      ))}
    </div>
  )
}
