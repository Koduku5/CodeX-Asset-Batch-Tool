// Isolated authored source/current-season snapshots. Uses real components and the real data hook.
import * as React from 'react'
import { createRoot } from 'react-dom/client'
import { GalleryStyleBrowser } from '../../../src/ui/features/gallery/gallery-style-browser'
import { GalleryToolbar } from '../../../src/ui/features/gallery/gallery-toolbar'
import { SeriesGalleryDialog } from '../../../src/ui/features/series/series-gallery-dialog'
import { GalleryStyleSourceButton } from '../../../src/ui/features/series/series-style-source'
import { useSeriesGallery } from '../../../src/ui/features/series/use-series-gallery'
import { WorkbenchMotion } from '../../../src/ui/features/workbench/workbench-motion'
import { Button } from '../../../src/ui/components/ui/button'
import type { GalleryAssetType } from '../../../src/ui/features/gallery/gallery-types'
import '../../../src/ui/styles/globals.css'

const styleId = 'style-' + 'a'.repeat(32), localId = 'style-' + 'b'.repeat(32)
const source = 'img-' + 'a'.repeat(64), current = 'img-' + 'b'.repeat(64), accepted = 'img-' + 'c'.repeat(64)
const pixel = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const base = { galleryStyleId: styleId, entityId: 'person', entityName: '小明', name: '校服', description: '学校日常穿着。', assetType: 'characters',
  creationSource: { projectId: 's1', seasonNumber: 1, galleryStyleId: styleId }, firstFormalBinding: { projectId: 's1', seasonNumber: 1, assetId: 'CHAR-001-EP1-S01', assetType: 'characters' },
  currentImageId: source, sharedImageId: 'image-' + 'a'.repeat(64), usedSeasons: [{ projectId: 's1', seasonNumber: 1 }, { projectId: 's2', seasonNumber: 2 }], waiting: false }
let adopted = false, conflict = false, taken = false
const calls: string[] = []
const request = async (projectId: string, path: string, method = 'GET', body?: object) => {
  if (method === 'PUT') {
    calls.push(JSON.stringify({ projectId, path, ...body }))
    if (conflict) throw new Error('来源已再次更新，请刷新后选择')
    if ((body as {galleryStyleId?:string}).galleryStyleId === styleId) adopted = true
    else taken = true
  }
  return { version: 1, projectId, styles: [{ ...base, owned: projectId === 's1', localStyleId: projectId === 's1' ? styleId : localId,
    localImageId: projectId === 's1' ? source : adopted ? accepted : current, sourceUpdated: projectId === 's2' && !adopted },
    {...base, galleryStyleId:'style-'+'c'.repeat(32), name:'雨衣', firstFormalBinding:null, creationSource:{...base.creationSource,galleryStyleId:'style-'+'c'.repeat(32)},
      owned:projectId==='s1', sourceUpdated:false, localStyleId:taken?'style-'+'d'.repeat(32):null,localImageId:taken?source:null,usedSeasons:[{projectId:'s1',seasonNumber:1}]}] }
}
function Harness() {
  const [project, setProject] = React.useState('s2'), [query, setQuery] = React.useState(''), [organized, setOrganized] = React.useState(false)
  const [types, setTypes] = React.useState<ReadonlySet<GalleryAssetType>>(new Set(['characters','creatures','extras','scenes','props','external']))
  const [, render] = React.useState(0)
  const catalog = useSeriesGallery({ projectId: project, enabled: true, request, onChanged: async () => render((n) => n + 1) })
  const local = { ...base, galleryStyleId: project === 's1' ? styleId : localId, assetId: project === 's1' ? 'CHAR-001-EP1-S01' : 'CHAR-050-EP30-S01', assetType: 'characters' as const,
    currentImageId: project === 's1' ? source : adopted ? accepted : current, entity: { entityId: 'person', name: '小明', defaultStyleId: null, defaultReason: '' } }
  return <WorkbenchMotion reduced={false}><main className="min-h-screen bg-background text-foreground">
    <div className="flex gap-3 p-4"><Button onClick={() => setProject(project === 's1' ? 's2' : 's1')}>切换季</Button><Button onClick={() => { conflict = !conflict }}>模拟来源冲突</Button></div>
    <div className="mx-auto max-w-7xl pl-16 min-[1051px]:pl-[260px]" data-testid="workspace">
      <GalleryToolbar projectId={project} actions={<div className="flex flex-wrap gap-2"><Button size="sm">返修审核</Button><SeriesGalleryDialog catalog={catalog} busy={false} localImageUrl={() => pixel} /><Button size="sm">导入图片</Button></div>}
        derivationOpen={false} enabledTypes={types} showAllTypes={() => setTypes(new Set(['characters','creatures','extras','scenes','props','external']))} showOnlyType={(value) => setTypes(new Set([value]))}
        query={query} setQuery={setQuery} refresh={() => void catalog.load()} refreshing={false} loading={false} organized={organized} setOrganized={setOrganized} />
      <div className="p-5"><p className="mb-4">本季图库 · 第 {project === 's1' ? 1 : 2} 季</p>
        <GalleryStyleBrowser styles={[local]} organized={organized} query={query} enabledTypes={types} selectedImageIds={new Set()} imageUrl={() => pixel}
          onOpen={async () => {}} onSelect={async () => {}} onDelete={async () => {}}
          renderContext={(style) => <GalleryStyleSourceButton style={style} catalog={catalog} busy={false} localImageUrl={() => pixel} />} />
      </div>
    </div><pre data-testid="calls">{calls.join('\n')}</pre><p data-testid="current">{local.currentImageId}</p>
  </main></WorkbenchMotion>
}
createRoot(document.getElementById('root')!).render(<Harness />)
