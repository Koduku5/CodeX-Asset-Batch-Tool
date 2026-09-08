import * as React from 'react'
import { ChevronDown, GitBranch, Wrench } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Progress } from '@/components/ui/progress'
import type { GalleryRevisionBatchStatus } from './gallery-types'
import { GalleryDerivationBatchDetail, type useGalleryDerivationBatches } from './gallery-derivation-batches'
import { galleryProgressBatches, galleryLaneProgress, GALLERY_RUNTIME_LABELS, type GalleryProgressBatch } from './gallery-task-progress-model'

type DerivationState = ReturnType<typeof useGalleryDerivationBatches>

function BatchDetail({ batch, derivations, retry, retrying }: {
  batch: GalleryProgressBatch; derivations?: DerivationState; retry?: (batch: GalleryRevisionBatchStatus) => void; retrying?: ReadonlySet<string>
}) {
  const runtime = batch.runtime
  const message = batch.demand ? batch.demand.execution?.message : runtime?.recovery.message || runtime?.message
  return <li className="studio-work-surface space-y-2 rounded-md border bg-background p-3 text-xs">
    <div className="flex flex-wrap items-center gap-2">
      <strong>{batch.lane === 'gallery-derivation' ? '衍生' : runtime?.kind === 'prompt_redraw' ? 'Prompt 重绘' : '图片返修'}</strong>
      <span>{GALLERY_RUNTIME_LABELS[batch.status] ?? batch.status}</span>
      <span className="text-muted-foreground">{new Date(batch.updatedAt).toLocaleString()}</span>
      <span className="ml-auto tabular-nums">完成 {batch.completed}/{batch.total}{batch.failed ? ` · 失败 ${batch.failed}` : ''}</span>
    </div>
    {(message || runtime?.capacity) && <p className="break-words text-muted-foreground">
      {message}
      {runtime?.queuePosition && !['completed', 'completed_with_failures', 'cancelled'].includes(batch.status) ? ` · 队列第 ${runtime.queuePosition} 位` : ''}
      {runtime?.capacity ? ` · 可用容量 ${runtime.capacity.available}/${runtime.capacity.effective}${runtime.capacity.cooldownUntil ? ' · 账号容量冷却中' : ''}` : ''}
    </p>}
    {runtime?.canRetryPreparation && retry && <Button size="sm" variant="outline" disabled={retrying?.has(runtime.batchId)} onClick={() => retry(runtime)}>
      重新准备失败项（{runtime.preparationFailed}）</Button>}
    {batch.demand && derivations && <GalleryDerivationBatchDetail batch={batch.demand} state={derivations} />}
  </li>
}

export function GalleryBatchProgress({ batches, loading, derivations, retry, retrying, error }: {
  batches: readonly GalleryRevisionBatchStatus[]; loading: boolean; derivations?: DerivationState
  retry?: (batch: GalleryRevisionBatchStatus) => void; retrying?: ReadonlySet<string>; error?: string
}) {
  const projected = React.useMemo(() => galleryProgressBatches(batches, derivations?.batches ?? []), [batches, derivations?.batches])
  const reading = loading || Boolean(derivations?.loading)
  return <section aria-label="图库任务进度" aria-busy={reading} className="studio-glass-panel mb-4 rounded-lg border bg-card px-3 py-2 text-card-foreground">
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
      <h2 className="text-xs font-semibold">图库任务进度</h2>
      <p className="text-[10px] text-muted-foreground">返修与衍生分别排队，共享账号出图容量。</p>
    </div>
    <div aria-live="polite" className="mt-2 grid gap-2">
      {(['gallery-revision', 'gallery-derivation'] as const).map((lane) => {
        const summary = galleryLaneProgress(projected, lane)
        const title = lane === 'gallery-revision' ? '返修' : '衍生'
        const Icon = lane === 'gallery-revision' ? Wrench : GitBranch
        return <div key={lane} className="grid gap-1.5 text-xs sm:grid-cols-[4rem_minmax(0,1fr)_auto] sm:items-center">
          <span className="flex items-center gap-2 font-medium"><Icon className="size-3.5" />{title}</span>
          <div className="min-w-0">
            <p className="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
              <span>{reading && !summary.total ? '正在读取' : summary.label}</span>
              {summary.total > 0 && <><span>生成 {summary.active}</span><span>等待 {summary.pending}</span>
                {summary.waitingReference > 0 && <span>等待参考图 {summary.waitingReference}</span>}
                <span>完成 {summary.completed}</span><span className={summary.failed ? 'text-destructive' : ''}>失败 {summary.failed}</span>
                {summary.cancelled > 0 && <span>取消 {summary.cancelled}</span>}</>}
            </p>
            {summary.total > 0 && <Progress aria-label={`${title}队列进度`} value={summary.percentage} className="mt-1 h-1" />}
          </div>
          {summary.total > 0 && <span className="text-[10px] tabular-nums text-muted-foreground">已处理 {summary.processed}/{summary.total}</span>}
        </div>
      })}
    </div>
    {(error || derivations?.error) && <p role="alert" className="mt-2 text-xs text-destructive">{[error, derivations?.error].filter(Boolean).join('；')}</p>}
    {projected.length > 0 && <details className="group mt-2 border-t pt-1 text-xs">
      <summary className="flex min-h-8 cursor-pointer list-none items-center gap-1 rounded-md font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        <ChevronDown className="size-3.5 transition-transform group-open:rotate-180" />批次操作与明细（{projected.length}）</summary>
      <ol className="mt-1 grid max-h-96 gap-2 overflow-y-auto">
        {projected.map((batch) => <BatchDetail key={batch.batchId} batch={batch} derivations={derivations} retry={retry} retrying={retrying} />)}
      </ol>
    </details>}
  </section>
}
