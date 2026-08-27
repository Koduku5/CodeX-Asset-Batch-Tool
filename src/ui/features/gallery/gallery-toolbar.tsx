import type { ReactNode } from "react"
import { RefreshCw, Search, X } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { SegmentedFilter } from "@/components/ui/segmented-filter"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { GALLERY_ASSET_TYPES } from "@/features/gallery/gallery-constants"
import type { GalleryAssetType, GalleryPoolConfig } from "@/features/gallery/gallery-types"
import { cn } from "@/lib/utils"

const GALLERY_TYPE_OPTIONS: readonly { value: "all" | GalleryAssetType; label: string }[] = [
  { value: "all", label: "全部" },
  ...GALLERY_ASSET_TYPES,
]

export function GalleryToolbar({
  actions, derivationOpen, enabledTypes, showAllTypes, showOnlyType,
  poolConfig, poolSaving, updatePool, observedConcurrency, query, setQuery,
  refresh, refreshing, loading, projectId,
}: {
  actions?: ReactNode
  derivationOpen: boolean
  enabledTypes: ReadonlySet<GalleryAssetType>
  showAllTypes: () => void
  showOnlyType: (type: GalleryAssetType) => void
  poolConfig: GalleryPoolConfig | null
  poolSaving: boolean
  updatePool: (concurrency: number) => void
  observedConcurrency: Pick<GalleryPoolConfig, "configured" | "effective"> | null
  query: string
  setQuery: (query: string) => void
  refresh: () => void
  refreshing: boolean
  loading: boolean
  projectId: string | null
}) {
  const activeType: "all" | GalleryAssetType = enabledTypes.size === 1
    ? [...enabledTypes][0] ?? "all"
    : "all"

  return (
    <div className={cn("flex shrink-0 flex-col gap-3 px-5 pt-3 pb-2 transition-[margin] sm:px-6", derivationOpen && "md:mr-[28rem]")}>
      <div className="grid min-w-0 grid-cols-1 items-start gap-2 lg:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]">
        <div className="hidden lg:block" aria-hidden="true" />
        <div className="flex min-w-0 justify-center lg:col-start-2">
          <SegmentedFilter
            ariaLabel="按资产类型筛选"
            options={GALLERY_TYPE_OPTIONS}
            value={activeType}
            onValueChange={(next) => next === "all" ? showAllTypes() : showOnlyType(next)}
          />
        </div>
        {actions && <div className="flex justify-end lg:col-start-3 lg:row-start-1">{actions}</div>}
      </div>
      <div className="flex min-w-0 flex-wrap items-center justify-end gap-2">
        <Label htmlFor="gallery-pool-concurrency" className="whitespace-nowrap text-xs text-muted-foreground">图库并发</Label>
        <Select value={poolConfig ? String(poolConfig.configured) : ""} onValueChange={(value) => updatePool(Number(value))} disabled={!poolConfig || poolSaving}>
          <SelectTrigger id="gallery-pool-concurrency" size="sm" className="w-20" aria-label="图库任务并发"><SelectValue placeholder="3" /></SelectTrigger>
          <SelectContent>{[1, 2, 3, 4].map((value) => <SelectItem key={value} value={String(value)}>{value} 路</SelectItem>)}</SelectContent>
        </Select>
        {observedConcurrency && observedConcurrency.effective < observedConcurrency.configured && (
          <Badge variant="outline">限流中 {observedConcurrency.effective}/{observedConcurrency.configured}</Badge>
        )}
        <div className="relative w-full min-w-0 sm:w-72">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input value={query} onChange={(event) => setQuery(event.target.value)} className="pr-8 pl-8" placeholder="搜索资产 ID 或名称" aria-label="搜索资产 ID 或名称" />
          {query && <button type="button" className="absolute top-1/2 right-1.5 grid size-7 -translate-y-1/2 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground" onClick={() => setQuery("")} aria-label="清空搜索"><X className="size-3.5" /></button>}
        </div>
        <Button variant="ghost" size="icon-sm" onClick={refresh} disabled={loading || refreshing || !projectId} aria-label="刷新图库">
          <RefreshCw className={cn((loading || refreshing) && "animate-spin")} />
        </Button>
      </div>
    </div>
  )
}
