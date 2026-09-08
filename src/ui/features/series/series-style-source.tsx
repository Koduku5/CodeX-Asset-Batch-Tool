import * as React from 'react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog'
import type { GalleryStyle } from '@/features/gallery/gallery-style-types'
import type { SharedStyle, SeriesGalleryState } from './use-series-gallery'

export function SeriesStyleAction({ style, catalog, busy }: { style: SharedStyle; catalog: SeriesGalleryState; busy: boolean }) {
  return <div className="space-y-2">
    {style.sourceUpdated && <p className="text-xs text-muted-foreground">来源有新主图。本季图片保留，接受后才会切换；原图留在本季历史。</p>}
    <Button variant="outline" size="sm" className="w-full" disabled={busy || catalog.loading || style.owned || Boolean(style.localStyleId && !style.sourceUpdated)}
      onClick={() => void catalog.mutate(style)}>{style.owned ? '本季创建' : style.sourceUpdated ? '接受来源更新'
        : style.localStyleId ? style.waiting ? '已接入 · 等待来源补图' : '已接入本季' : '接入本季'}</Button>
  </div>
}

export function SeriesStyleDetails({ style, catalog, busy, localImageUrl }: {
  style: SharedStyle; catalog: SeriesGalleryState; busy: boolean; localImageUrl: (imageId: string) => string
}) {
  return <div className="space-y-4">
    <dl className="flex flex-wrap gap-x-5 gap-y-2 text-xs">
      <div><dt className="text-muted-foreground">来源季</dt><dd>{style.creationSource?.seasonNumber ? `第 ${style.creationSource.seasonNumber} 季` : '来源季未记录'}</dd></div>
      <div><dt className="text-muted-foreground">使用季</dt><dd>{style.usedSeasons?.length ? [...new Set(style.usedSeasons.map((entry) => entry.seasonNumber))].map((n) => `第 ${n} 季`).join('、') : '暂无使用记录'}</dd></div>
    </dl>
    <div className={style.localImageId && !style.owned ? 'grid gap-3 sm:grid-cols-2' : 'grid gap-3'}>
      {style.localImageId && !style.owned && <figure><figcaption className="mb-2 text-xs font-medium">本季采用</figcaption>
        <img src={localImageUrl(style.localImageId)} alt="本季采用图片" className="h-60 w-full rounded-lg bg-muted object-contain" /></figure>}
      <figure><figcaption className="mb-2 text-xs font-medium">来源当前主图</figcaption>
        {style.currentImageId ? <img src={catalog.imageUrl(style.currentImageId)} alt="来源当前主图" className="h-60 w-full rounded-lg bg-muted object-contain" />
          : <p className="grid h-60 place-items-center rounded-lg bg-muted p-4 text-center text-sm text-muted-foreground">来源尚无主图，接入后等待补图。</p>}</figure>
    </div>
    {style.description && <details><summary className="cursor-pointer text-xs">查看造型说明</summary><p className="mt-2 whitespace-pre-wrap break-words text-sm">{style.description}</p></details>}
    {catalog.error && <p role="alert" className="text-sm text-destructive">{catalog.error}<Button size="sm" variant="ghost" onClick={() => void catalog.load()}>刷新来源</Button></p>}
    <SeriesStyleAction style={style} catalog={catalog} busy={busy} />
  </div>
}

export function GalleryStyleSourceButton({ style, catalog, busy, localImageUrl }: {
  style: GalleryStyle; catalog: SeriesGalleryState; busy: boolean; localImageUrl: (imageId: string) => string
}) {
  const [open, setOpen] = React.useState(false)
  const shared = catalog.styles.find((entry) => entry.localStyleId === style.galleryStyleId
    || entry.galleryStyleId === style.creationSource?.galleryStyleId && entry.creationSource?.projectId === style.creationSource?.projectId)
  if (!shared) return null
  return <Dialog open={open} onOpenChange={(value) => { setOpen(value); if (value) void catalog.load() }}>
    <DialogTrigger asChild><Button variant="ghost" size="sm" className={shared.sourceUpdated ? 'w-full text-info' : 'w-full text-muted-foreground'}>
      {shared.sourceUpdated ? '来源有更新' : '来源与使用季'}</Button></DialogTrigger>
    <DialogContent className="sm:max-w-2xl"><DialogHeader><DialogTitle>{style.entity.name} · {style.name}</DialogTitle>
      <DialogDescription>核对本季图片与系列来源。</DialogDescription></DialogHeader>
      <SeriesStyleDetails style={shared} catalog={catalog} busy={busy} localImageUrl={localImageUrl} />
    </DialogContent>
  </Dialog>
}
