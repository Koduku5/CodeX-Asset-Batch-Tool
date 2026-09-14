import * as React from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog'
import { GalleryStyleBrowser } from '@/features/gallery/gallery-style-browser'
import { GALLERY_ASSET_TYPES } from '@/features/gallery/gallery-constants'
import type { SeriesGalleryState } from './use-series-gallery'
import { SeriesStyleAction, SeriesStyleDetails } from './series-style-source'

const types = new Set(GALLERY_ASSET_TYPES.map((type) => type.value))
const selected = new Set<string>()
const noAction = async () => {}

export function SeriesGalleryDialog({ catalog, busy, localImageUrl }: {
  catalog: SeriesGalleryState; busy: boolean; localImageUrl: (id: string) => string
}) {
  const [open, setOpen] = React.useState(false)
  const [query, setQuery] = React.useState('')
  const [organized, setOrganized] = React.useState(false)
  const [detailId, setDetailId] = React.useState<string | null>(null)
  const detail = catalog.styles.find((style) => style.galleryStyleId === detailId)
  React.useEffect(() => () => catalog.setConsumerActive(false), [catalog.setConsumerActive])
  React.useEffect(() => { setDetailId(null); setQuery('') }, [catalog.projectId])
  return <Dialog open={open} onOpenChange={(value) => { setOpen(value); catalog.setConsumerActive(value) }}>
    <DialogTrigger asChild><Button variant="outline" size="sm">系列图库</Button></DialogTrigger>
    <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-6xl"><DialogHeader><DialogTitle>系列图库 · 全部季</DialogTitle>
      <DialogDescription>浏览整个系列的资产。查看、筛选不会改变本季清单；需要使用时，在具体造型中接入本季。</DialogDescription></DialogHeader>
      <div className="flex flex-wrap gap-2"><Input aria-label="搜索系列造型" placeholder="搜索主体、造型或来源编号" value={query} onChange={(event) => setQuery(event.target.value)} className="min-w-40 flex-1" />
        <Button variant="outline" aria-pressed={organized} onClick={() => setOrganized(!organized)}>按主体整理</Button>
        <Button variant="outline" disabled={catalog.loading} onClick={() => void catalog.load()}>刷新</Button></div>
      {catalog.error && <p role="alert" className="text-sm text-destructive">{catalog.error}</p>}
      {catalog.loading && <p role="status" className="text-sm text-muted-foreground">正在读取系列图库…</p>}
      <GalleryStyleBrowser styles={catalog.styles} organized={organized} query={query} enabledTypes={types} selectedImageIds={selected}
        imageUrl={catalog.imageUrl} onSelect={noAction} onDelete={noAction} openEmpty
        onOpen={async (style) => setDetailId(style.galleryStyleId)} renderActions={(style) => <SeriesStyleAction
          style={catalog.styles.find((entry) => entry.galleryStyleId === style.galleryStyleId)!} catalog={catalog} busy={busy} />} />
      <Dialog open={Boolean(detail)} onOpenChange={(value) => { if (!value) setDetailId(null) }}><DialogContent className="sm:max-w-2xl"><DialogHeader>
        <DialogTitle>{detail?.entityName} · {detail?.name}</DialogTitle><DialogDescription>系列来源与本季使用</DialogDescription></DialogHeader>
        {detail && <SeriesStyleDetails style={detail} catalog={catalog} busy={busy} localImageUrl={localImageUrl} />}
      </DialogContent></Dialog>
    </DialogContent>
  </Dialog>
}
