import * as React from 'react'
import { createRoot } from 'react-dom/client'
import { Button } from '../../src/ui/components/ui/button'
import { ProductionWorkbench } from '../../src/ui/features/workbench/production-workbench'
import { GalleryDialog } from '../../src/ui/features/gallery/gallery-dialog'
import { GalleryAdapter } from '../../src/ui/services/gallery-adapter.mjs'
import { useGalleryRevisionBatches } from '../../src/ui/features/gallery/use-gallery-revision-batches'
import { WorkbenchMotion } from '../../src/ui/features/workbench/workbench-motion'
import '../../src/ui/styles/globals.css'

const adapter = new GalleryAdapter({ bridge: null, baseUrl: '/__demo' })
function Gallery({ notify, back }: { notify: (message: string) => void; back: () => void }) {
  const revisions = useGalleryRevisionBatches({ adapter, notify, open: true, projectId: 'p' })
  return <GalleryDialog presentation="workspace" open onOpenChange={() => {}} onReturnToMonitor={back}
    adapter={adapter} projectId="p" projectName="小明 · 图库演示" revisions={revisions} notify={notify} />
}
function Demo() {
  const [queue, setQueue] = React.useState(false)
  const [gallery, setGallery] = React.useState(false)
  const [notice, setNotice] = React.useState('')
  const trigger = React.useRef<HTMLButtonElement>(null)
  return <main className="dark flex h-dvh min-h-0 flex-col overflow-hidden bg-background text-foreground">
    <header className="flex shrink-0 flex-wrap items-center justify-between gap-4 border-b px-6 py-4">
      <div><h1 className="text-xl font-semibold">交互演示</h1><p className="mt-1 text-sm text-muted-foreground">独立样例，可放心修改。使用预写资料与已有示例图，不调用模型。</p></div>
      <a href="/" className="text-sm underline underline-offset-4">返回正式监听工作台</a>
    </header>
    {gallery ? <div className="min-h-0 flex-1"><Gallery notify={setNotice} back={() => setGallery(false)} /></div> : <section className="mx-auto grid min-h-0 max-w-5xl gap-6 overflow-auto p-6 sm:grid-cols-2">
      <article className="rounded-xl border p-6"><h2 className="text-lg font-semibold">黑帽男子与小明 · 完整队列</h2><p className="my-4 text-sm text-muted-foreground">核对身份歧义、出场事实和重要性依据，查看同一实体的不同造型；世界观与制作说明已填入示例。</p><Button ref={trigger} onClick={() => setQueue(true)}>出图队列检查编辑</Button></article>
      <article className="rounded-xl border p-6"><h2 className="text-lg font-semibold">图库 · 返修审核与图片详情</h2><p className="my-4 text-sm text-muted-foreground">校服、礼服主图有明确示例提示词和多轮返修历史；另有无提示词的外部导入图。衍生位置使用已有示例图片，仅供检查界面。</p><Button onClick={() => setGallery(true)}>打开图库演示</Button></article>
    </section>}
    {notice && <p role="status" className="shrink-0 border-t px-6 py-3 text-sm">{notice}</p>}
    <ProductionWorkbench projectId="review-fixture" projectName="小明与黑帽男子 · 第 2 季" open={queue} onOpenChange={setQueue} returnFocusRef={trigger} />
  </main>
}
createRoot(document.getElementById('root')!).render(<WorkbenchMotion reduced={false}><Demo /></WorkbenchMotion>)
