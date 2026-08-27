import * as React from "react"
import { ChevronLeft, ChevronRight, ImagePlus, X } from "lucide-react"
import * as m from "motion/react-m"

import { cn } from "@/lib/utils"

export type ReferenceCardArcItem = {
  id: string
  imageUrl?: string
  label: string
  selected?: boolean
  upload?: boolean
}

export function ReferenceCardArc({
  angle = 30,
  className,
  duration = 0.5,
  gap = 70,
  hoverIntensity = 1,
  items,
  onDropFiles,
  onRemoveItem,
  onToggleItem,
  onUpload,
  uploadDisabled = false,
  yOffset = 10,
}: {
  angle?: number
  className?: string
  duration?: number
  gap?: number
  hoverIntensity?: number
  items: ReferenceCardArcItem[]
  onDropFiles?: (files: FileList) => void
  onRemoveItem?: (id: string) => void
  onToggleItem?: (id: string, selected: boolean) => void
  onUpload?: () => void
  uploadDisabled?: boolean
  yOffset?: number
}) {
  const [hovered, setHovered] = React.useState(false)
  const uploadItem = items.find((item) => item.upload)
  const referenceItems = items.filter((item) => !item.upload)
  const pageCount = Math.max(1, Math.ceil(referenceItems.length / 4))
  const [page, setPage] = React.useState(pageCount - 1)
  const safePage = Math.min(page, pageCount - 1)
  const visibleItems = [
    ...referenceItems.slice(safePage * 4, safePage * 4 + 4),
    ...(uploadItem ? [uploadItem] : []),
  ]
  const expanded = hovered || visibleItems.some((item) => !item.upload)
  const center = (visibleItems.length - 1) / 2
  const divisor = Math.max(center, 1)

  React.useEffect(() => {
    setPage(pageCount - 1)
  }, [pageCount])

  return (
    <div
      className={cn("relative flex h-56 w-44 items-center justify-center", className)}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      {visibleItems.map((item, index) => {
        const distance = index - center
        const magnitude = Math.abs(distance)
        const targetRotate = expanded ? distance * (angle / divisor) * hoverIntensity : 0
        const targetX = expanded ? distance * (gap / divisor) * hoverIntensity : 0
        const targetY = expanded
          ? (magnitude === center
              ? yOffset
              : magnitude > 0
                ? -0.2 * yOffset
                : -yOffset) * hoverIntensity
          : 0

        return (
          <m.div
            key={item.id}
            animate={{
              rotate: targetRotate,
              scale: hovered && distance === 0 ? 1.05 : 1,
              x: targetX,
              y: targetY,
            }}
            transition={{ type: "spring", stiffness: 180, damping: 20, mass: 0.8, duration }}
            style={{ zIndex: Math.round(10 - magnitude), originX: 0.5, originY: 1 }}
            className={cn(
              "absolute inset-0 overflow-hidden rounded-2xl border bg-neutral-900 shadow-[0_12px_28px_-10px_rgba(0,0,0,.72)] outline-none",
              item.upload
                ? "border-dashed border-white/22 bg-neutral-950/96"
                : item.selected
                  ? "border-white/45 ring-1 ring-white/12"
                  : "border-white/8",
            )}
          >
            {item.upload ? (
              <button
                type="button"
                aria-label="继续添加参考图"
                className="grid size-full place-items-center text-white/58 outline-none transition-colors hover:bg-white/5 hover:text-white focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-white/75"
                disabled={uploadDisabled}
                onClick={onUpload}
                onDragOver={(event) => event.preventDefault()}
                onDrop={(event) => {
                  event.preventDefault()
                  if (!uploadDisabled && event.dataTransfer.files.length) onDropFiles?.(event.dataTransfer.files)
                }}
              >
                <span className="text-center text-xs"><ImagePlus className="mx-auto mb-2 size-7" />添加参考图</span>
              </button>
            ) : (
              <button
                type="button"
                aria-label={`${item.selected ? "取消选择" : "选择"}${item.label}`}
                aria-pressed={item.selected === true}
                className="size-full text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-white/75"
                onClick={() => onToggleItem?.(item.id, item.selected !== true)}
              >
                <img src={item.imageUrl ?? ""} alt={item.label} className="size-full object-cover" draggable={false} />
                <span className="absolute inset-x-0 bottom-0 truncate bg-black/72 px-2.5 py-2 text-left text-[10px] text-white/88">
                  {item.label}
                </span>
              </button>
            )}
            {!item.upload && onRemoveItem && (
              <button
                type="button"
                aria-label={`删除参考图 ${item.label}`}
                className={cn(
                  "absolute top-2 z-20 grid size-6 place-items-center rounded-full border border-white/14 bg-black/72 text-white/72 shadow-md outline-none transition-colors hover:bg-black hover:text-white focus-visible:ring-2 focus-visible:ring-white/80",
                  distance < 0 ? "left-2" : "right-2",
                )}
                disabled={uploadDisabled}
                onClick={(event) => {
                  event.stopPropagation()
                  onRemoveItem(item.id)
                }}
              >
                <X className="size-3.5" />
              </button>
            )}
          </m.div>
        )
      })}
      {pageCount > 1 && (
        <div className="absolute inset-x-0 bottom-0 z-30 flex items-center justify-between" role="group" aria-label="参考图分页">
          <button
            type="button"
            className="grid size-7 place-items-center rounded-full border border-white/14 bg-black/76 text-white/78 outline-none transition-colors hover:bg-black hover:text-white focus-visible:ring-2 focus-visible:ring-white/80 disabled:opacity-35"
            aria-label="查看上一组参考图"
            disabled={safePage === 0}
            onClick={() => setPage((current) => Math.max(0, current - 1))}
          >
            <ChevronLeft className="size-4" aria-hidden="true" />
          </button>
          <span className="rounded-full bg-black/72 px-2 py-1 text-[10px] tabular-nums text-white/72" aria-live="polite">
            {safePage + 1} / {pageCount}
          </span>
          <button
            type="button"
            className="grid size-7 place-items-center rounded-full border border-white/14 bg-black/76 text-white/78 outline-none transition-colors hover:bg-black hover:text-white focus-visible:ring-2 focus-visible:ring-white/80 disabled:opacity-35"
            aria-label="查看下一组参考图"
            disabled={safePage === pageCount - 1}
            onClick={() => setPage((current) => Math.min(pageCount - 1, current + 1))}
          >
            <ChevronRight className="size-4" aria-hidden="true" />
          </button>
        </div>
      )}
    </div>
  )
}
