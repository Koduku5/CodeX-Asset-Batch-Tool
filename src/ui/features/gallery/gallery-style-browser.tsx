import * as React from "react"
import { ArrowLeft, ImageOff, ListChecks } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog"
import type { GalleryAssetType, GalleryStyle } from "./gallery-types"
import { GalleryStyleProvenance } from './gallery-style-provenance'

export function GalleryStyleBrowser<Style extends GalleryStyle>({ styles, organized, query, enabledTypes, selectedImageIds,
  imageUrl, onOpen, onSelect, renderActions, renderContext, toolbar, openEmpty = false,
  emptyMessage = "暂无造型，导入资产或完成剧本资产分析后会显示在这里。",
  hasMore = false, loadingMore = false, onLoadMore, total,
  entityId: controlledEntityId, onEntityChange }: {
  styles: readonly Style[]; organized: boolean; query: string; enabledTypes: ReadonlySet<GalleryAssetType>
  selectedImageIds: ReadonlySet<string>; imageUrl: (id: string) => string
  onOpen: (style: Style) => Promise<void>; onSelect: (styles: readonly Style[], checked: boolean) => Promise<void>
  onDelete?: (style: Style) => Promise<void>
  renderActions?: (style: Style) => React.ReactNode
  renderContext?: (style: Style) => React.ReactNode
  toolbar?: React.ReactNode
  openEmpty?: boolean
  emptyMessage?: string
  hasMore?: boolean
  loadingMore?: boolean
  onLoadMore?: () => Promise<void> | void
  total?: number
  entityId?: string | null
  onEntityChange?: (entityId: string | null) => void
}) {
  const [localEntityId, setLocalEntityId] = React.useState<string | null>(null)
  const entityId = onEntityChange ? controlledEntityId ?? null : localEntityId
  const setEntityId = React.useCallback((next: string | null) => {
    if (onEntityChange) onEntityChange(next)
    else setLocalEntityId(next)
  }, [onEntityChange])
  const [limit, setLimit] = React.useState(48)
  const [error, setError] = React.useState("")
  const [emptyStyle, setEmptyStyle] = React.useState<Style | null>(null)
  const [selectionMode, setSelectionMode] = React.useState(false)
  const anchor = React.useRef<string | null>(null)
  const filter = query.trim().toLocaleLowerCase()
  const visible = styles.filter((style) => enabledTypes.has(style.assetType)
    && `${style.entity.name} ${style.name} ${style.assetId ?? ""} ${style.imageAssetId ?? ""} ${style.galleryStyleId}`.toLocaleLowerCase().includes(filter))
  React.useEffect(() => {
    if (!onEntityChange) setLocalEntityId(null)
    setLimit(48)
    anchor.current = null
  }, [organized, query, enabledTypes, onEntityChange])
  const groups = new Map<string, Style[]>()
  for (const style of visible) groups.set(style.entityId, [...(groups.get(style.entityId) ?? []), style])
  const members = organized && entityId ? groups.get(entityId) ?? [] : visible
  const run = async (action: () => Promise<void>) => {
    setError("")
    try { await action() } catch (cause) { setError(cause instanceof Error ? cause.message : "图库操作失败") }
  }
  const selection = async (style: Style, checked: boolean, shift: boolean) => {
    const start = members.findIndex((member) => member.galleryStyleId === anchor.current)
    const end = members.indexOf(style)
    const chosen = shift && start >= 0 ? members.slice(Math.min(start, end), Math.max(start, end) + 1) : [style]
    await onSelect(chosen.filter((member) => member.currentImageId), checked)
    if (!shift || start < 0) anchor.current = style.galleryStyleId
  }
  const cards = organized && !entityId ? [...groups.values()] : members.map((style) => [style])
  const visibleCardLimit = onLoadMore ? cards.length : limit
  return <section aria-label="项目造型图库" className="space-y-3">
    {!renderActions && <div className="flex flex-wrap items-center gap-3" aria-label="图库常用操作">
      {toolbar}
      <Button variant={selectionMode ? "default" : "outline"} aria-pressed={selectionMode} onClick={() => setSelectionMode((value) => !value)}><ListChecks />{selectionMode ? "结束多选" : "多选图片"}</Button>
      <span className="text-xs text-muted-foreground">勾选多张 · Shift 连选{selectedImageIds.size > 0 ? ` · 已选 ${selectedImageIds.size} 张` : ""}</span>
    </div>}
    {entityId && organized && <div className="flex items-center gap-3">
      <Button variant="ghost" size="sm" onClick={() => { setEntityId(null); setLimit(48) }}><ArrowLeft />全部主体</Button>
      <h3 className="text-sm font-semibold">{members[0]?.entity.name}</h3>
    </div>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {!cards.length && <p className="py-12 text-center text-sm text-muted-foreground">{query ? "没有匹配的造型" : emptyMessage}</p>}
    <div className="gallery-style-grid grid items-start gap-4">
      {cards.slice(0, visibleCardLimit).map((group) => {
        const collected = organized && !entityId
        const style = group[0]!
        const entityStyles = collected && style.entityStyleCount == null
          ? styles.filter((item) => item.entityId === style.entityId)
          : [style]
        const defaultStyle = entityStyles.find((item) => item.galleryStyleId === style.entity.defaultStyleId)
        const hasImage = (item: Style | undefined) => Boolean(item?.currentImageId || item?.coverImageId)
        const cover = collected ? (hasImage(defaultStyle) ? defaultStyle : entityStyles.find(hasImage)) : style
        const coverImageId = cover?.currentImageId ?? cover?.coverImageId
        const title = collected ? style.entity.name : `${style.entity.name === style.name ? "" : `${style.entity.name}·`}${style.name}`
        const selected = !collected && Boolean(style.currentImageId && selectedImageIds.has(style.currentImageId))
        return <article key={collected ? style.entityId : style.galleryStyleId} data-selected={selected} className="gallery-style-card studio-glass-panel relative min-w-0 overflow-hidden rounded-xl border bg-card text-card-foreground">
          <button type="button" className="block w-full text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            aria-label={`${selectionMode && !collected ? "选择" : "打开"} ${title}${collected ? " 主体" : " 造型"}`} onClick={(event) => {
              if (collected) { setEntityId(style.entityId); setLimit(48) }
              else if (!renderActions && style.currentImageId && (selectionMode || event.shiftKey || event.ctrlKey || event.metaKey)) {
                void run(() => selection(style, event.shiftKey ? true : !selected, event.shiftKey))
              }
              else if (!openEmpty && !(style.currentImageId ?? style.coverImageId)) setEmptyStyle(style)
              else void run(() => onOpen(style))
            }}>
            <span className="grid aspect-[3/4] place-items-center overflow-hidden bg-muted">
              {coverImageId ? <img src={imageUrl(coverImageId)} alt={title} loading="lazy" className="size-full object-contain" />
                : <span className="grid justify-items-center gap-2 p-3 text-center text-xs text-muted-foreground"><ImageOff />{collected && !style.entity.defaultStyleId ? style.entity.defaultReason : "尚无主图"}</span>}
            </span>
            <span className="block truncate px-3 pt-3 text-sm font-semibold" title={title}>{title}</span>
            <span className="block truncate px-3 pb-3 pt-1 text-xs text-muted-foreground">{collected ? `${style.entityStyleCount ?? group.length} 个造型` : style.assetId ?? (style.assetType === "external" ? "外部导入" : "未绑定资产")}</span>
          </button>
          {!collected && (renderActions ? <div className="border-t p-2">{renderActions(style)}</div>
            : style.currentImageId && <div className="absolute left-3 top-3">
              <StyleCheckbox checked={selectedImageIds.has(style.currentImageId)} label={`选择 ${title}`}
                onChange={(checked, shift) => void run(() => selection(style, checked, shift))} />
            </div>)}
          {!collected && renderContext?.(style)}
        </article>
      })}
    </div>
    {((onLoadMore && hasMore) || (!onLoadMore && cards.length > limit)) && <div className="flex justify-center"><Button variant="outline" disabled={loadingMore} onClick={() => {
      if (onLoadMore) void onLoadMore()
      else setLimit((n) => n + 48)
    }}>{loadingMore ? "正在加载…" : `加载更多（已显示 ${Math.min(visibleCardLimit, cards.length)} / ${total ?? cards.length}）`}</Button></div>}
    <Dialog open={Boolean(emptyStyle)} onOpenChange={(open) => { if (!open) setEmptyStyle(null) }}>
      <DialogContent className="studio-control-theme studio-workspace-theme dark"><DialogHeader><DialogTitle>{emptyStyle?.entity.name}·{emptyStyle?.name}</DialogTitle><DialogDescription>尚无主图</DialogDescription></DialogHeader>
        <p className="whitespace-pre-wrap break-words text-sm">{emptyStyle?.description || "尚无造型说明"}</p>
        <GalleryStyleProvenance style={emptyStyle} />
      </DialogContent>
    </Dialog>
  </section>
}

function StyleCheckbox({ checked, label, onChange }: { checked: boolean; label: string; onChange: (checked: boolean, shift: boolean) => void }) {
  const shift = React.useRef(false)
  return <Checkbox className="gallery-image-checkbox size-6" checked={checked} aria-label={label} onPointerDown={(event) => { shift.current = event.shiftKey }}
    onKeyDown={(event) => { if (event.key === " " || event.key === "Enter") shift.current = event.shiftKey }}
    onCheckedChange={(next) => { onChange(next === true, shift.current); shift.current = false }} />
}
