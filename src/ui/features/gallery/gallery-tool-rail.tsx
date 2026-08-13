import * as React from "react"
import { PanelRightOpen, Sparkles } from "lucide-react"

import { cn } from "@/lib/utils"

export const GalleryToolRail = React.forwardRef<HTMLButtonElement, {
  open: boolean
  selectedCount: number
  onOpen: () => void
}>(function GalleryToolRail({
  open,
  selectedCount,
  onOpen,
}, ref) {
  if (open) return null
  return (
    <nav
      className="absolute top-1/2 right-0 z-20 -translate-y-1/2"
      aria-label="图库功能"
    >
      <div className="group/tool-tab relative h-14 w-12">
        <button
          ref={ref}
          type="button"
          onClick={onOpen}
          aria-label="展开图库衍生功能"
          aria-expanded={open}
          className={cn(
            "absolute inset-y-0 right-0 flex h-14 w-12 items-center justify-start gap-2 overflow-hidden rounded-l-xl border border-r-0 bg-popover px-2 text-left shadow-panel outline-none transition-[width,color,box-shadow,background-color,border-color] duration-200 ease-standard",
            "hover:w-44 hover:border-primary/35 hover:bg-accent focus-visible:w-44 focus-visible:ring-2 focus-visible:ring-ring",
          )}
        >
          <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary">
            <Sparkles className="size-4" />
          </span>
          <span className="min-w-0 whitespace-nowrap opacity-0 transition-opacity duration-150 group-hover/tool-tab:opacity-100 group-focus-within/tool-tab:opacity-100">
            <span className="block text-xs font-semibold">衍生功能</span>
            <span className="mt-0.5 flex items-center gap-1 text-[10px] text-muted-foreground">
              <PanelRightOpen className="size-3" />
              {selectedCount ? `已选 ${selectedCount} 项` : "展开后选择预设"}
            </span>
          </span>
        </button>
      </div>
    </nav>
  )
})
