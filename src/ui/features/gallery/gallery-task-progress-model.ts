import type { GalleryRevisionBatchStatus } from './gallery-types'
import type { DerivationBatch } from './gallery-derivation-types'

export const GALLERY_RUNTIME_LABELS: Record<string, string> = {
  queued: '已排队', awaiting_capacity: '等待容量', turn_starting: '正在启动任务', worker_active: '正在生成',
  recovering_output: '正在恢复落库', retry_wait: '等待重试', environment_blocked: '环境阻断', integrity_blocked: '完整性阻断',
  completed: '已完成', completed_with_failures: '完成但有失败', cancelled: '已取消', unknown: '状态待确认',
  waiting_reference: '等待参考图', active: '正在生成', pausing: '暂停收尾中', paused: '已暂停', cancelling: '取消收尾中', failed: '失败',
}
const terminal = new Set(['completed', 'completed_with_failures', 'cancelled'])
export type GalleryProgressBatch = {
  batchId: string; lane: GalleryRevisionBatchStatus['lane']; updatedAt: string; status: string
  total: number; active: number; pending: number; waitingReference: number; completed: number; failed: number; cancelled: number
  runtime?: GalleryRevisionBatchStatus; demand?: DerivationBatch
}

// The demand includes not-yet-dispatched items. Its execution uses the same batch ID,
// so it replaces that execution's counts rather than being counted a second time.
export function galleryProgressBatches(runtime: readonly GalleryRevisionBatchStatus[], demands: readonly DerivationBatch[]): GalleryProgressBatch[] {
  const byId = new Map<string, GalleryProgressBatch>(runtime.map((batch) => [batch.batchId, {
    batchId: batch.batchId, lane: batch.lane, updatedAt: batch.updatedAt, status: batch.runtimeStatus,
    total: batch.total, active: batch.active, pending: batch.pending, waitingReference: 0,
    completed: batch.completed, failed: batch.failed, cancelled: 0, runtime: batch,
  }]))
  for (const demand of demands) {
    const existing = byId.get(demand.batchId)
    const executionStatus = demand.execution?.runtimeStatus ?? existing?.runtime?.runtimeStatus
    const blockedExecution = ['environment_blocked', 'integrity_blocked', 'recovering_output', 'retry_wait', 'awaiting_capacity', 'turn_starting'].includes(executionStatus ?? '')
    const status = demand.state === 'running' && !terminal.has(demand.status) && blockedExecution ? executionStatus! : demand.status
    byId.set(demand.batchId, {
      batchId: demand.batchId, lane: 'gallery-derivation', updatedAt: demand.updatedAt, status,
      total: demand.total, active: demand.active, pending: demand.queued, waitingReference: demand.waiting_reference,
      completed: demand.completed, failed: demand.failed, cancelled: demand.cancelled, demand, runtime: existing?.runtime,
    })
  }
  return [...byId.values()]
}

export function galleryLaneProgress(batches: readonly GalleryProgressBatch[], lane: GalleryProgressBatch['lane']) {
  const members = batches.filter((batch) => batch.lane === lane)
  const live = members.filter((batch) => !terminal.has(batch.status))
  const latest = [...members].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0]
  const shown = live.length ? live : latest ? [latest] : []
  const sum = (key: 'total' | 'active' | 'pending' | 'waitingReference' | 'completed' | 'failed' | 'cancelled') => shown.reduce((total, batch) => total + batch[key], 0)
  const total = sum('total'), completed = sum('completed'), failed = sum('failed'), cancelled = sum('cancelled')
  const processed = Math.min(total, completed + failed + cancelled)
  const statuses = [...new Set(shown.map((batch) => GALLERY_RUNTIME_LABELS[batch.status] ?? batch.status))]
  return { batches: members, liveCount: live.length, total, active: sum('active'), pending: sum('pending'), waitingReference: sum('waitingReference'), completed, failed, cancelled,
    processed, percentage: total ? Math.round(processed / total * 100) : 0, label: statuses.join(' · ') || '暂无任务' }
}
