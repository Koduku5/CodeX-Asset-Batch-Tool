import * as React from "react"
import { FolderOpen, ImageOff, Trash2 } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Checkbox } from "@/components/ui/checkbox"
import { Skeleton } from "@/components/ui/skeleton"
import {
  GALLERY_INTEGRITY_LABELS,
  GALLERY_LINEAGE_LABELS,
} from "@/features/gallery/gallery-constants"
import type { GalleryAsset, GalleryVersion } from "@/features/gallery/gallery-types"
import { currentVersionOf } from "@/features/gallery/gallery-types"
import { cn } from "@/lib/utils"
import { AssetImportanceBadge } from "@/features/workbench/asset-importance-panel"

const THUMBNAIL_HEIGHT_REM = 10

const aspectRatioOf = (version: GalleryVersion, fallback: number) => (
  version.width && version.height ? version.width / version.height : fallback
)

function GalleryImagePreview({
  assetName,
  imageUrl,
  version,
}: {
  assetName: string
  imageUrl: string
  version: GalleryVersion
}) {
  const [loaded, setLoaded] = React.useState(false)
  const [failed, setFailed] = React.useState(false)

  return (
    <span className="relative block min-w-0 overflow-hidden bg-muted">
      {!loaded && !failed && <Skeleton className="absolute inset-0 rounded-none" />}
      {failed ? (
        <span className="absolute inset-0 grid place-items-center text-xs text-muted-foreground">
          <ImageOff className="size-5" />
        </span>
      ) : (
        <img
          src={imageUrl}
          alt={`${assetName} 图片`}
          loading="lazy"
          decoding="async"
          className={cn(
            "absolute inset-0 size-full object-contain transition-[opacity,transform] duration-200 group-hover:scale-[1.015]",
            loaded ? "opacity-100" : "opacity-0",
          )}
          onLoad={() => setLoaded(true)}
          onError={() => setFailed(true)}
        />
      )}
    </span>
  )
}

function GalleryCard({
  asset,
  checked,
  imageUrl,
  onOpen,
  onCheckedChange,
  onDelete,
}: {
  asset: GalleryAsset
  checked: boolean
  imageUrl: (imageId: string) => string
  onOpen: () => void
  onCheckedChange: (checked: boolean, selectRange: boolean) => void
  onDelete: () => void
}) {
  const primary = currentVersionOf(asset)
  const turnaround = asset.derivationMembers.find((member) => member.outputPurpose === "turnaround") ?? null
  const primaryAspectRatio = aspectRatioOf(primary, 3 / 4)
  const turnaroundAspectRatio = turnaround ? aspectRatioOf(turnaround, 16 / 9) : 0
  const combinedAspectRatio = primaryAspectRatio + turnaroundAspectRatio
  const shiftSelection = React.useRef(false)
  const diagnosticLabel = primary.integrityStatus !== "available"
    ? GALLERY_INTEGRITY_LABELS[primary.integrityStatus]
    : !["root", "ok"].includes(primary.lineageStatus)
      ? GALLERY_LINEAGE_LABELS[primary.lineageStatus]
      : null

  return (
    <article
      className={cn(
        "relative min-w-0 shrink-0 overflow-hidden rounded-lg border bg-card shadow-sm transition-[border-color,box-shadow,transform] hover:-translate-y-0.5 hover:shadow-panel",
        checked && "border-primary/65 ring-2 ring-primary/15",
      )}
      style={{
        contentVisibility: "auto",
        containIntrinsicSize: `${THUMBNAIL_HEIGHT_REM + 2.25}rem`,
        width: `min(100%, ${combinedAspectRatio * THUMBNAIL_HEIGHT_REM}rem)`,
      }}
    >
      <button
        type="button"
        className="group relative block h-40 w-full overflow-hidden focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        onClick={onOpen}
        aria-label={`打开 ${asset.assetName} 图片组`}
      >
        <span
          className="grid size-full"
          style={{ gridTemplateColumns: turnaround
            ? `${primaryAspectRatio}fr ${turnaroundAspectRatio}fr`
            : "1fr" }}
        >
          <GalleryImagePreview
            key={primary.imageId}
            assetName={asset.assetName}
            imageUrl={imageUrl(primary.imageId)}
            version={primary}
          />
          {turnaround && (
            <GalleryImagePreview
              key={turnaround.imageId}
              assetName={asset.assetName}
              imageUrl={imageUrl(turnaround.imageId)}
              version={turnaround}
            />
          )}
        </span>
        <span className="absolute inset-0 grid place-items-center bg-black/0 text-white transition-colors group-hover:bg-black/12 group-focus-visible:bg-black/12">
          <FolderOpen className="size-5 opacity-0 drop-shadow-md transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100" />
        </span>
      </button>

      <div className="flex h-9 min-w-0 items-center gap-2 border-t px-2">
        <Checkbox
          checked={checked}
          onPointerDown={(event) => {
            shiftSelection.current = event.shiftKey
          }}
          onKeyDown={(event) => {
            if (event.key === " " || event.key === "Enter") shiftSelection.current = event.shiftKey
          }}
          onCheckedChange={(next) => {
            const selectRange = shiftSelection.current
            shiftSelection.current = false
            onCheckedChange(next === true, selectRange)
          }}
          aria-label={`选择 ${asset.assetId} ${asset.assetName}`}
        />
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-xs font-semibold" title={asset.assetName}>{asset.assetName}</h3>
          <AssetImportanceBadge assetId={asset.assetId} />
          <p className="truncate font-mono text-[9px] text-muted-foreground" title={asset.assetId}>{asset.assetId}</p>
        </div>
        <button type="button" className="grid size-7 place-items-center rounded-md text-muted-foreground hover:bg-destructive/10 hover:text-destructive" onClick={onDelete} aria-label={`删除 ${asset.assetName} 的全部图库图片`} title="删除该资产全部图片">
          <Trash2 className="size-3.5" />
        </button>
      </div>

      {diagnosticLabel && (
        <Badge variant="destructive" className="absolute top-1.5 right-1.5 shadow-sm">
          <ImageOff />{diagnosticLabel}
        </Badge>
      )}
    </article>
  )
}

export function GalleryGrid({
  assets,
  imageUrl,
  selectedImageIds,
  onOpen,
  onToggleSelection,
  onDeleteAsset,
}: {
  assets: readonly GalleryAsset[]
  compact?: boolean
  imageUrl: (imageId: string) => string
  selectedImageIds: ReadonlySet<string>
  onOpen: (assetId: string) => void
  onToggleSelection: (imageId: string, checked: boolean, selectRange?: boolean) => void
  onDeleteAsset: (asset: GalleryAsset) => void
}) {
  return (
    <div className="flex flex-wrap items-start gap-2.5" aria-label="项目资产图库">
      {assets.map((asset) => (
        <GalleryCard
          key={asset.assetId}
          asset={asset}
          checked={selectedImageIds.has(asset.currentImageId)}
          imageUrl={imageUrl}
          onOpen={() => onOpen(asset.assetId)}
          onCheckedChange={(checked, selectRange) => (
            onToggleSelection(asset.currentImageId, checked, selectRange)
          )}
          onDelete={() => onDeleteAsset(asset)}
        />
      ))}
    </div>
  )
}

export function GalleryGridSkeleton() {
  return (
    <div className="flex flex-wrap items-start gap-2.5" aria-label="图库加载中">
      {[0, 1, 2, 3, 4, 5, 6, 7].map((index) => (
        <div key={index} className="w-28 shrink-0 overflow-hidden rounded-lg border bg-card">
          <Skeleton className="h-40 w-full rounded-none" />
          <div className="flex h-9 items-center gap-2 border-t px-2">
            <Skeleton className="size-4" />
            <Skeleton className="h-5 flex-1" />
          </div>
        </div>
      ))}
    </div>
  )
}
