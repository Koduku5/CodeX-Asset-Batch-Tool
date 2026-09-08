import * as React from "react"
import { ArrowLeft, ImageOff } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog"
import type { GalleryAssetType, GalleryStyle } from "./gallery-types"
import { GalleryStyleProvenance } from './gallery-style-provenance'

export function GalleryStyleBrowser({ styles, organized, query, enabledTypes, selectedImageIds,
  imageUrl, onOpen, onSelect, renderActions, renderContext, openEmpty = false }: {
  styles: readonly GalleryStyle[]; organized: boolean; query: string; enabledTypes: ReadonlySet<GalleryAssetType>
  selectedImageIds: ReadonlySet<string>; imageUrl: (id: string) => string
  onOpen: (style: GalleryStyle) => Promise<void>; onSelect: (style: GalleryStyle, checked: boolean) => Promise<void>
  onDelete?: (style: GalleryStyle) => Promise<void>
  renderActions?: (style: GalleryStyle) => React.ReactNode
  renderContext?: (style: GalleryStyle) => React.ReactNode
  openEmpty?: boolean
}) {
  const [entityId, setEntityId] = React.useState<string | null>(null)
  const [limit, setLimit] = React.useState(48)
  const [error, setError] = React.useState("")
  const [emptyStyle, setEmptyStyle] = React.useState<GalleryStyle | null>(null)
  const anchor = React.useRef<string | null>(null)
  const filter = query.trim().toLocaleLowerCase()
  const visible = styles.filter((style) => enabledTypes.has(style.assetType)
    && `${style.entity.name} ${style.name} ${style.assetId ?? ""}`.toLocaleLowerCase().includes(filter))
  React.useEffect(() => { setEntityId(null); setLimit(48); anchor.current = null }, [organized, query, enabledTypes])
  const groups = new Map<string, GalleryStyle[]>()
  for (const style of visible) groups.set(style.entityId, [...(groups.get(style.entityId) ?? []), style])
  const members = organized && entityId ? groups.get(entityId) ?? [] : visible
  const run = async (action: () => Promise<void>) => {
    setError("")
    try { await action() } catch (cause) { setError(cause instanceof Error ? cause.message : "图库操作失败") }
  }
  const selection = async (style: GalleryStyle, checked: boolean, shift: boolean) => {
    const start = members.findIndex((member) => member.galleryStyleId === anchor.current)
    const end = members.indexOf(style)
    const chosen = shift && start >= 0 ? members.slice(Math.min(start, end), Math.max(start, end) + 1) : [style]
    for (const member of chosen) if (member.currentImageId) await onSelect(member, checked)
    if (!shift) anchor.current = style.galleryStyleId
  }
  const cards = organized && !entityId ? [...groups.values()] : members.map((style) => [style])
  return <section aria-label="项目造型图库" className="space-y-3">
    {entityId && organized && <div className="flex items-center gap-3">
      <Button variant="ghost" size="sm" onClick={() => { setEntityId(null); setLimit(48) }}><ArrowLeft />全部主体</Button>
      <h3 className="text-sm font-semibold">{members[0]?.entity.name}</h3>
    </div>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {!cards.length && <p className="py-12 text-center text-sm text-muted-foreground">{query ? "没有匹配的造型" : "暂无造型，导入资产或完成剧本资产分析后会显示在这里。"}</p>}
    <div className="grid grid-cols-2 items-start gap-3 sm:grid-cols-3 lg:grid-cols-5 xl:grid-cols-6">
      {cards.slice(0, limit).map((group) => {
        const collected = organized && !entityId
        const style = group[0]!
        const entityStyles = collected ? styles.filter((item) => item.entityId === style.entityId) : [style]
        const defaultStyle = entityStyles.find((item) => item.galleryStyleId === style.entity.defaultStyleId)
        const hasImage = (item: GalleryStyle | undefined) => Boolean(item?.currentImageId || item?.coverImageId)
        const cover = collected ? (hasImage(defaultStyle) ? defaultStyle : entityStyles.find(hasImage)) : style
        const coverImageId = cover?.currentImageId ?? cover?.coverImageId
        const title = collected ? style.entity.name : `${style.entity.name === style.name ? "" : `${style.entity.name}·`}${style.name}`
        return <article key={collected ? style.entityId : style.galleryStyleId} className="studio-glass-panel min-w-0 overflow-hidden rounded-lg border bg-card text-card-foreground">
          <button type="button" className="block w-full text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            aria-label={`打开 ${title}${collected ? " 主体" : " 造型"}`} onClick={() => {
              if (collected) { setEntityId(style.entityId); setLimit(48) }
              else if (!openEmpty && !(style.currentImageId ?? style.coverImageId)) setEmptyStyle(style)
              else void run(() => onOpen(style))
            }}>
            <span className="grid h-40 place-items-center overflow-hidden bg-muted">
              {coverImageId ? <img src={imageUrl(coverImageId)} alt={title} loading="lazy" className="size-full object-contain" />
                : <span className="grid justify-items-center gap-2 p-3 text-center text-xs text-muted-foreground"><ImageOff />{collected && !style.entity.defaultStyleId ? style.entity.defaultReason : "尚无主图"}</span>}
            </span>
            <span className="block truncate px-2 pt-2 text-xs font-semibold" title={title}>{title}</span>
            <span className="block truncate px-2 pb-2 text-[10px] text-muted-foreground">{collected ? `${group.length} 个造型` : style.assetId ?? (style.assetType === "external" ? "外部导入" : "未绑定资产")}</span>
          </button>
          {!collected && (renderActions ? <div className="border-t p-2">{renderActions(style)}</div>
            : style.currentImageId && <div className="flex items-center justify-between border-t px-2 py-1">
              <StyleCheckbox checked={selectedImageIds.has(style.currentImageId)} label={`选择 ${title}`}
                onChange={(checked, shift) => void run(() => selection(style, checked, shift))} />
            </div>)}
          {!collected && renderContext?.(style)}
        </article>
      })}
    </div>
    {cards.length > limit && <div className="flex justify-center"><Button variant="outline" onClick={() => setLimit((n) => n + 48)}>加载更多（已显示 {Math.min(limit, cards.length)} / {cards.length}）</Button></div>}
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
  return <Checkbox checked={checked} aria-label={label} onPointerDown={(event) => { shift.current = event.shiftKey }}
    onKeyDown={(event) => { if (event.key === " " || event.key === "Enter") shift.current = event.shiftKey }}
    onCheckedChange={(next) => { onChange(next === true, shift.current); shift.current = false }} />
}
