import * as React from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog'
import { GalleryStyleBrowser } from '@/features/gallery/gallery-style-browser'
import { GalleryStyleProvenance } from '@/features/gallery/gallery-style-provenance'
import { GALLERY_ASSET_TYPES } from '@/features/gallery/gallery-constants'
import type { GalleryStyle } from '@/features/gallery/gallery-style-types'
import { controlAdapter } from '@/services/application-adapters'
import { validateSeriesStyleCatalog } from '@/services/gallery-style-contract.mjs'

type SharedStyle = GalleryStyle & { localStyleId: string | null; localImageId: string | null;
  sharedImageId: string | null; sourceUpdated: boolean; waiting: boolean; owned: boolean; entityName: string }
type Catalog = { version: number; projectId: string; styles: SharedStyle[] }
const types = new Set(GALLERY_ASSET_TYPES.map((type) => type.value))
const selected = new Set<string>()
const noAction = async () => {}

export function SeriesGalleryDialog({ projectId, busy, onChanged }: {
  projectId: string; busy: boolean; onChanged: () => Promise<void>
}) {
  const [open, setOpen] = React.useState(false)
  const [styles, setStyles] = React.useState<SharedStyle[]>([])
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState('')
  const [query, setQuery] = React.useState('')
  const [organized, setOrganized] = React.useState(false)
  const [detailId, setDetailId] = React.useState<string | null>(null)
  const generation = React.useRef(0)
  const apply = (value: Catalog) => {
    const catalog = validateSeriesStyleCatalog(value) as Catalog
    if (catalog.projectId !== projectId) throw new Error('系列图库响应项目不一致')
    setStyles(catalog.styles)
  }
  const load = async () => {
    const token = ++generation.current
    setLoading(true); setError('')
    try { const result = await controlAdapter.seriesRequest(projectId, '/gallery') as Catalog; if (token === generation.current) apply(result) }
    catch (cause) { if (token === generation.current) setError(cause instanceof Error ? cause.message : '读取失败') }
    finally { if (token === generation.current) setLoading(false) }
  }
  React.useEffect(() => {
    setStyles([]); setDetailId(null)
    if (open) void load()
    return () => { generation.current++ }
  }, [projectId, open])
  const mutate = async (style: SharedStyle) => {
    const token = ++generation.current
    setLoading(true); setError('')
    try {
      const result = await controlAdapter.seriesRequest(projectId, '/gallery', 'PUT', {
        galleryStyleId: style.galleryStyleId, action: style.sourceUpdated ? 'accept' : 'take',
        expectedSourceImageId: style.sourceUpdated ? style.currentImageId : null
      }) as Catalog
      if (token === generation.current) { apply(result); await onChanged() }
    } catch (cause) { if (token === generation.current) setError(cause instanceof Error ? cause.message : '接入失败') }
    finally { if (token === generation.current) setLoading(false) }
  }
  const actions = (style: SharedStyle) => <div className="space-y-2">
    {style.sourceUpdated && <p className="text-xs text-muted-foreground">来源有新主图，本季仍保留当前图片。</p>}
    <Button variant="outline" size="sm" className="w-full" disabled={busy || loading || style.owned || Boolean(style.localStyleId && !style.sourceUpdated)}
      onClick={() => void mutate(style)}>{style.owned ? '本季创建' : style.sourceUpdated ? '接受来源更新'
        : style.waiting ? '等待来源补图' : style.localStyleId ? '已接入本季' : '接入本季'}</Button>
  </div>
  const detail = styles.find((style) => style.galleryStyleId === detailId)
  const imageUrl = (imageId: string) => {
    const style = styles.find((item) => item.currentImageId === imageId)
    return style?.sharedImageId ? `/api/projects/${encodeURIComponent(projectId)}/series-assets/images/${style.sharedImageId}/content` : ''
  }
  return <Dialog open={open} onOpenChange={setOpen}><DialogTrigger asChild><Button variant="outline" size="sm">系列图库</Button></DialogTrigger>
    <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-6xl"><DialogHeader><DialogTitle>系列图库</DialogTitle>
      <DialogDescription>查找历季正式与自由造型。接入后保留独立的本季图片；来源换图时，可自行选择是否接受。</DialogDescription></DialogHeader>
      <div className="flex flex-wrap gap-2"><Input aria-label="搜索系列造型" placeholder="搜索主体、造型或正式编号" value={query} onChange={(event) => setQuery(event.target.value)} className="min-w-0 flex-1" />
        <Button variant="outline" aria-pressed={organized} onClick={() => setOrganized(!organized)}>按主体整理</Button>
        <Button variant="outline" disabled={loading} onClick={() => void load()}>刷新</Button></div>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {loading && <p role="status" className="text-sm text-muted-foreground">正在同步系列图库…</p>}
      <GalleryStyleBrowser styles={styles} organized={organized} query={query} enabledTypes={types} selectedImageIds={selected}
        imageUrl={imageUrl} onSelect={noAction} onDelete={noAction} openEmpty
        onOpen={async (style) => setDetailId(style.galleryStyleId)} renderActions={(style) => actions(styles.find((item) => item.galleryStyleId === style.galleryStyleId)!)} />
      <Dialog open={Boolean(detail)} onOpenChange={(value) => { if (!value) setDetailId(null) }}><DialogContent><DialogHeader>
        <DialogTitle>{detail?.entityName} · {detail?.name}</DialogTitle><DialogDescription>系列造型详情</DialogDescription></DialogHeader>
        {detail?.currentImageId ? <img src={imageUrl(detail.currentImageId)} alt={detail.name} className="max-h-72 w-full object-contain" /> : <p>来源尚无主图，接入后等待补图。</p>}
        <p className="whitespace-pre-wrap break-words text-sm">{detail?.description}</p><GalleryStyleProvenance style={detail} />
        {detail?.localImageId && <p className="text-xs text-muted-foreground">本季采用版本：{detail.localImageId.slice(-8)}</p>}
        {detail && actions(detail)}
      </DialogContent></Dialog>
    </DialogContent>
  </Dialog>
}
