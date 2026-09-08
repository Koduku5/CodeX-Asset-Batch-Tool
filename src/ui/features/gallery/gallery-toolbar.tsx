import type { ReactNode } from "react"
import { RefreshCw, Search, X } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { SegmentedFilter } from "@/components/ui/segmented-filter"
import { GALLERY_ASSET_TYPES } from "@/features/gallery/gallery-constants"
import type { GalleryAssetType } from "@/features/gallery/gallery-types"
import { cn } from "@/lib/utils"
import { Switch } from "@/components/ui/switch"

const GALLERY_TYPE_OPTIONS: readonly { value: "all" | GalleryAssetType; label: string }[] = [
  { value: "all", label: "全部" },
  ...GALLERY_ASSET_TYPES,
]

export function GalleryToolbar({
  navigation, actions, derivationOpen, enabledTypes, showAllTypes, showOnlyType,
  query, setQuery, refresh, refreshing, loading, projectId, organized, setOrganized,
}: {
  navigation?: ReactNode
  actions?: ReactNode
  derivationOpen: boolean
  enabledTypes: ReadonlySet<GalleryAssetType>
  showAllTypes: () => void
  showOnlyType: (type: GalleryAssetType) => void
  query: string
  setQuery: (query: string) => void
  refresh: () => void
  refreshing: boolean
  loading: boolean
  projectId: string | null
  organized: boolean
  setOrganized: (value: boolean) => void
}) {
  const activeType: "all" | GalleryAssetType = enabledTypes.size === 1
    ? [...enabledTypes][0] ?? "all"
    : "all"

  return (
    <div className={cn("studio-glass-panel @container/gallery-toolbar flex shrink-0 flex-col gap-3 border-b px-4 py-4 transition-[margin] sm:px-5", derivationOpen && "md:mr-[28rem]")}>
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2" aria-label="图库导航与操作">
        {navigation && <div className="flex min-w-0 flex-wrap items-center gap-2">{navigation}</div>}
        {actions && <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-2">{actions}</div>}
      </div>
      <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-3 @min-[50rem]/gallery-toolbar:grid-cols-[minmax(0,1fr)_minmax(12rem,16rem)_auto]" aria-label="图库筛选">
        <div className="col-span-2 min-w-0 @min-[50rem]/gallery-toolbar:col-span-1">
          <SegmentedFilter
            ariaLabel="按资产类型筛选"
            options={GALLERY_TYPE_OPTIONS}
            value={activeType}
            onValueChange={(next) => next === "all" ? showAllTypes() : showOnlyType(next)}
          />
        </div>
        <div className="relative min-w-0">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input value={query} onChange={(event) => setQuery(event.target.value)} className="pr-8 pl-8" placeholder="搜索资产 ID 或名称" aria-label="搜索资产 ID 或名称" />
          {query && <button type="button" className="absolute top-1/2 right-1.5 grid size-7 -translate-y-1/2 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground" onClick={() => setQuery("")} aria-label="清空搜索"><X className="size-3.5" /></button>}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <label className="flex cursor-pointer items-center gap-2 whitespace-nowrap text-sm"><Switch checked={organized} onCheckedChange={setOrganized} aria-label="收纳" />收纳</label>
          <Button variant="ghost" size="icon-sm" onClick={refresh} disabled={loading || refreshing || !projectId} aria-label="刷新图库">
            <RefreshCw className={cn((loading || refreshing) && "animate-spin")} />
          </Button>
        </div>
      </div>
    </div>
  )
}
