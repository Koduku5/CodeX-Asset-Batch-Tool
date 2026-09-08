// Authored isolated state snapshots; uses the production progress UI and control hook.
import * as React from 'react'
import { createRoot } from 'react-dom/client'
import { GalleryBatchProgress } from '../../../src/ui/features/gallery/gallery-batch-progress'
import { useGalleryDerivationBatches } from '../../../src/ui/features/gallery/gallery-derivation-batches'
import type { DerivationBatch } from '../../../src/ui/features/gallery/gallery-derivation-types'
import type { GalleryAdapterLike, GalleryRevisionBatchStatus } from '../../../src/ui/features/gallery/gallery-types'
import '../../../src/ui/styles/globals.css'

const initial: DerivationBatch = { version: 1, projectId: 'p', batchId: 'd', createdAt: '2026-09-08T01:00:00Z', updatedAt: '2026-09-08T01:00:00Z',
  state: 'running', status: 'active', total: 4, active: 1, queued: 0, waiting_reference: 1, completed: 1, failed: 1, cancelled: 0,
  canPause: true, canResume: false, canCancel: true, canRetry: true, execution: null,
  items: [{ sourceLabel: '小明（校服）', targetLabel: '小明（校服）三视图', sourceImageId: null, imageId: null, targetStyleId: null, status: 'waiting_reference', message: '等待主图' }] }
let demand = { ...initial }
const calls: string[] = []
const adapter = {
  listDerivationBatches: async () => ({ batches: [demand] }),
  controlDerivationBatch: async ({ action, projectId, batchId }) => {
    calls.push(`${projectId}:${batchId}:${action}`)
    if (action === 'pause') demand = { ...demand, status: 'paused', active: 0, queued: 1, canPause: false, canResume: true }
    if (action === 'resume') demand = { ...demand, status: 'active', active: 1, queued: 0, canPause: true, canResume: false }
    if (action === 'cancel') demand = { ...demand, status: 'cancelled', active: 0, queued: 0, waiting_reference: 0, cancelled: 2, canPause: false, canResume: false, canRetry: false, canCancel: false }
    return demand
  },
} as GalleryAdapterLike
function Harness() {
  const [mode, setMode] = React.useState('both')
  const [revision, setRevision] = React.useState(0)
  const [category, setCategory] = React.useState('全部')
  const derivations = useGalleryDerivationBatches({ projectId: mode === 'empty' ? null : 'p', adapter, refreshVersion: revision, notify: () => {}, onImagesChanged: () => {}, open: true })
  const runtime = { version: 3, projectId: 'p', batchId: 'd', lane: 'gallery-derivation', runtimeStatus: 'worker_active', kind: 'derivation',
    total: 3, completed: 1, failed: 1, active: 1, pending: 0, updatedAt: initial.updatedAt, recovery: { message: '' },
    message: '正在生成', capacity: { available: 1, effective: 3 }, queuePosition: 1, canRetryPreparation: false } as GalleryRevisionBatchStatus
  const revisions = mode === 'empty' ? [] : [runtime, { ...runtime, batchId: 'r', lane: 'gallery-revision', kind: 'prompt_redraw', canRetryPreparation: true, preparationFailed: 1 } as GalleryRevisionBatchStatus]
  return <main className="min-h-screen bg-background p-5 text-foreground"><h1 className="mb-3">图库进度隔离验收</h1>
    <div className="mb-4 flex gap-3"><button onClick={() => setMode(mode === 'empty' ? 'both' : 'empty')}>切换空队列</button>
      <button onClick={() => setCategory(category === '全部' ? '角色' : '全部')}>切换类别</button>
      <button onClick={() => setRevision(revision + 1)}>刷新</button><span>{category}</span></div>
    <GalleryBatchProgress batches={revisions} loading={false} derivations={derivations} retry={() => { calls.push('retry-preparation'); setRevision(revision + 1) }} />
    <p>这里开始展示图库图片</p><pre data-testid="calls">{calls.join('\n')}</pre>
  </main>
}
createRoot(document.getElementById('root')!).render(<Harness />)
