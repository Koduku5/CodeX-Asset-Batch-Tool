import * as React from "react"
import { Button } from "@/components/ui/button"
import type { GalleryAdapterLike, GalleryNotify } from "./gallery-types"
import type { DerivationBatch, DerivationControl } from "./gallery-derivation-types"
import { safeMessage } from "@/lib/error-message"
import { createGalleryReadScope } from "@/services/gallery-read-lifecycle.mjs"

const labels = { waiting_reference: "等待参考图", queued: "已就绪", active: "正在执行", pausing: "暂停收尾中", paused: "已暂停",
  cancelling: "取消收尾中", cancelled: "已取消", completed: "已完成", completed_with_failures: "完成但有失败", failed: "失败" }

export function useGalleryDerivationBatches({ projectId, adapter, refreshVersion, notify, onImagesChanged, open }: {
  projectId: string | null; adapter: Pick<GalleryAdapterLike, "controlDerivationBatch" | "listDerivationBatches">; refreshVersion: number; notify: GalleryNotify; onImagesChanged: () => void; open: boolean
}) {
  const [batches, setBatches] = React.useState<readonly DerivationBatch[]>([])
  const [error, setError] = React.useState("")
  const [busy, setBusy] = React.useState("")
  const [confirmCancel, setConfirmCancel] = React.useState("")
  const [revision, setRevision] = React.useState(0)
  const [loading, setLoading] = React.useState(false)
  const onImages = React.useRef(onImagesChanged)
  onImages.current = onImagesChanged
  const completion = React.useRef("")
  const currentProject = React.useRef(projectId)
  const [readScope] = React.useState(createGalleryReadScope)
  currentProject.current = projectId
  React.useEffect(() => {
    setBatches([]); setError(""); setBusy(""); setConfirmCancel(""); completion.current = ""
  }, [projectId])
  React.useEffect(() => {
    if (!projectId || !open) { setLoading(false); if (!projectId) setBatches([]); return }
    setLoading(true)
    let stopped = false
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      let active = true
      const read = readScope.start("batches")
      try {
        const result = await adapter.listDerivationBatches({ projectId, signal: read.signal })
        if (stopped) return
        setBatches(result.batches); setError("")
        const fingerprint = JSON.stringify(result.batches.map((batch) => [batch.batchId, batch.completed]))
        if (completion.current && completion.current !== fingerprint) onImages.current()
        completion.current = fingerprint
        active = result.batches.some((batch) => !["completed", "completed_with_failures", "cancelled"].includes(batch.status))
      } catch (cause) { if (!stopped) setError(safeMessage(cause, "衍生批次读取失败")) }
      finally { read.finish(); if (!stopped) { setLoading(false); timer = setTimeout(() => void poll(), active ? 2500 : 30000) } }
    }
    void poll()
    return () => { stopped = true; readScope.cancelAll(); clearTimeout(timer) }
  }, [adapter, projectId, readScope, refreshVersion, revision, open])
  const control = async (batch: DerivationBatch, action: DerivationControl) => {
    if (!projectId || busy) return
    const requestedProject = projectId
    setBusy(batch.batchId)
    try {
      await adapter.controlDerivationBatch({ projectId, batchId: batch.batchId, action })
      if (currentProject.current !== requestedProject) return
      setConfirmCancel(""); setRevision((value) => value + 1)
    } catch (cause) { if (currentProject.current === requestedProject) notify(safeMessage(cause, "衍生批次操作失败"), "error") }
    finally { if (currentProject.current === requestedProject) setBusy("") }
  }
  return { batches, loading, error, busy, confirmCancel, setConfirmCancel, control }
}

export function GalleryDerivationBatchDetail({ batch, state }: { batch: DerivationBatch; state: ReturnType<typeof useGalleryDerivationBatches> }) {
  const { busy, confirmCancel, setConfirmCancel, control } = state
  return <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap gap-2">
          {batch.canPause && <Button size="sm" variant="outline" disabled={Boolean(busy)} onClick={() => void control(batch, "pause")}>暂停</Button>}
          {batch.canResume && <Button size="sm" variant="outline" disabled={Boolean(busy)} onClick={() => void control(batch, "resume")}>继续</Button>}
          {batch.canRetry && <Button size="sm" variant="outline" disabled={Boolean(busy)} onClick={() => void control(batch, "retry")}>重试</Button>}
          {batch.canCancel && <Button size="sm" variant="ghost" disabled={Boolean(busy)} onClick={() => setConfirmCancel(batch.batchId)}>取消批次</Button>}
        </div></div>
      {confirmCancel === batch.batchId && <div role="alert" className="flex flex-wrap items-center gap-2 rounded-md border p-2 text-xs">
        <span>取消全部未完成项？已完成图片保留，在途任务完成安全收尾。</span>
        <Button size="sm" variant="destructive" disabled={Boolean(busy)} onClick={() => void control(batch, "cancel")}>确认取消</Button>
        <Button size="sm" variant="ghost" onClick={() => setConfirmCancel("")}>返回</Button></div>}
      <p className="text-xs text-muted-foreground" aria-live="polite">成功 {batch.completed} · 执行 {batch.active} · 就绪 {batch.queued} · 等待参考图 {batch.waiting_reference} · 失败 {batch.failed}{batch.cancelled ? ` · 取消 ${batch.cancelled}` : ""}</p>
      <details><summary className="cursor-pointer text-xs">查看 {batch.total} 项需求与参考对象</summary>
        <ul className="mt-2 max-h-72 space-y-2 overflow-y-auto">{batch.items.map((item, index) => <li key={index} className="rounded-md bg-muted/50 p-2 text-xs">
          <p>{item.targetLabel} · {labels[item.status]}</p><p className="mt-1 text-muted-foreground">参考：{item.sourceLabel}</p>
          {item.message && <p className="mt-1 break-words text-muted-foreground">{item.message}</p>}
          {item.sourceImageId && <p className="mt-1 break-all text-[10px] text-muted-foreground">固定版本：{item.sourceImageId}</p>}
        </li>)}</ul></details>
    </div>
}
