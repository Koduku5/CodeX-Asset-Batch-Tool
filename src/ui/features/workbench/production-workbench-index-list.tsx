import * as React from "react"
import { productionContentStates } from "./production-content-editors"
import type { ProductionWorkbenchIndexItem } from "./production-workbench-types"

const ROW_HEIGHT = 64
const OVERSCAN = 6

export function ProductionWorkbenchIndexList({ items, currentKey, canEdit, selectedKeys, loading, onSelect }: {
  items: ProductionWorkbenchIndexItem[]; currentKey: string | null; canEdit: boolean
  selectedKeys: string[]; loading: boolean; onSelect: (item: ProductionWorkbenchIndexItem, pair: boolean) => void
}) {
  const viewport = React.useRef<HTMLElement>(null)
  const [scrollTop, setScrollTop] = React.useState(0)
  const [height, setHeight] = React.useState(640)
  React.useLayoutEffect(() => {
    const node = viewport.current
    if (!node) return
    const update = () => setHeight(node.clientHeight || 640)
    update()
    const observer = new ResizeObserver(update)
    observer.observe(node)
    return () => observer.disconnect()
  }, [])
  React.useEffect(() => { if (viewport.current) viewport.current.scrollTop = 0; setScrollTop(0) }, [items])
  const start = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN)
  const end = Math.min(items.length, Math.ceil((scrollTop + height) / ROW_HEIGHT) + OVERSCAN)
  return <nav ref={viewport} className="min-h-0 flex-1 overflow-y-auto p-2" aria-label="主体与造型制作清单"
    onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}>
    <div className="relative" style={{ height: items.length * ROW_HEIGHT }}>
      {items.slice(start, end).map((item, offset) => <button key={item.key} type="button"
        data-index-row={start + offset} aria-current={currentKey === item.key ? "true" : undefined}
        aria-pressed={canEdit && selectedKeys.includes(item.key)}
        onClick={(event) => onSelect(item, event.shiftKey)} onKeyDown={(event) => {
          if (event.shiftKey && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); onSelect(item, true) }
        }} style={{ top: (start + offset) * ROW_HEIGHT, height: ROW_HEIGHT - 4 }}
        className="absolute left-0 right-0 block min-w-0 overflow-hidden rounded-lg border border-transparent px-2.5 py-2 text-left transition-colors hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring aria-[current=true]:border-l-foreground/70 aria-[current=true]:bg-muted/40 aria-pressed:border-primary/50 aria-pressed:bg-primary/10">
        <span className="flex items-start justify-between gap-2"><strong className="min-w-0 truncate text-[13px] leading-5">{item.assetName}</strong>{canEdit && selectedKeys.includes(item.key) && <span className="shrink-0 rounded bg-primary/10 px-1 text-[10px] leading-5 text-primary">已选</span>}</span>
        <span className="mt-0.5 block truncate text-[11px] leading-4 text-muted-foreground">{item.assetId ?? "待锁定编号"}{item.isReuse ? " · 复用" : ""}</span>
        {item.productionState && item.productionState !== "ready" && <span className="mt-0.5 block text-[11px] text-muted-foreground">制作说明 · {productionContentStates[item.productionState]}</span>}
      </button>)}
    </div>
    {!loading && !items.length && <p className="px-2 py-4 text-xs leading-6 text-muted-foreground">暂无匹配资产。</p>}
  </nav>
}
