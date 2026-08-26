import { RefreshCw, Search, X } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { GALLERY_ASSET_TYPES } from "@/features/gallery/gallery-constants"
import type { GalleryAssetType, GalleryPoolConfig } from "@/features/gallery/gallery-types"
import { cn } from "@/lib/utils"

export function GalleryToolbar({
  derivationOpen, enabledTypes, toggleType, visibleAssetCount, allVisibleSelected,
  visibleSelectedCount, selectVisibleAssets, poolConfig, poolSaving, updatePool,
  observedConcurrency, query, setQuery, refresh, refreshing, loading, projectId,
}: {
  derivationOpen: boolean
  enabledTypes: ReadonlySet<GalleryAssetType>
  toggleType: (type: GalleryAssetType, enabled: boolean) => void
  visibleAssetCount: number
  allVisibleSelected: boolean
  visibleSelectedCount: number
  selectVisibleAssets: (selected: boolean) => void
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
  return (
    <div className={cn("flex flex-col gap-3 border-b bg-muted/10 px-5 py-3 transition-[margin] lg:flex-row lg:items-center lg:justify-between sm:px-6", derivationOpen && "md:mr-[28rem]")}>
      <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2">
        <fieldset className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2">
          <legend className="sr-only">按资产类型筛选</legend>
          {GALLERY_ASSET_TYPES.map(({ value, label }) => (
            <div key={value} className="flex items-center gap-1.5">
              <Checkbox id={`gallery-filter-${value}`} checked={enabledTypes.has(value)} onCheckedChange={(checked) => toggleType(value, checked === true)} />
              <Label htmlFor={`gallery-filter-${value}`} className="text-xs font-normal">{label}</Label>
            </div>
          ))}
        </fieldset>
        <div className="flex items-center gap-1.5 border-l pl-4">
          <Checkbox
            id="gallery-select-visible"
            checked={allVisibleSelected ? true : visibleSelectedCount > 0 ? "indeterminate" : false}
            disabled={!visibleAssetCount}
            onCheckedChange={(checked) => selectVisibleAssets(checked === true)}
          />
          <Label htmlFor="gallery-select-visible" className="text-xs font-medium">全选已显示（{visibleAssetCount}）</Label>
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-2">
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
