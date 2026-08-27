import * as React from "react"
import { Ban, RefreshCcw, RotateCcw, ShieldAlert } from "lucide-react"

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import type {
  GenerationQuarantineActionState,
  GenerationQuarantinedResult,
} from "@/features/generation/generation-contracts"
import {
  quarantineActionAvailability,
  quarantineReasonPresentation,
} from "@/features/generation/quarantine/quarantine-presentation.mjs"
import type { JsonRecord } from "@/lib/app-types"

type QuarantineActions = {
  discardQuarantinedResult: (
    claimId: string,
    requeue: boolean,
    confirmed: boolean,
  ) => Promise<boolean>
  quarantineActionState: Record<string, GenerationQuarantineActionState>
  recheckQuarantinedResult: (claimId: string) => Promise<boolean>
}

function QuarantineDiscardDialog({ busy, onConfirm, requeue, result }: {
  busy: boolean
  onConfirm: () => Promise<boolean>
  requeue: boolean
  result: GenerationQuarantinedResult
}) {
  const [open, setOpen] = React.useState(false)
  const restoreFocus = React.useRef(false)
  const triggerRef = React.useRef<HTMLButtonElement>(null)

  React.useEffect(() => {
    if (!open && !busy && restoreFocus.current) {
      restoreFocus.current = false
      triggerRef.current?.focus()
    }
  }, [busy, open])

  const confirm = async (event: React.MouseEvent<HTMLButtonElement>) => {
    event.preventDefault()
    try {
      await onConfirm()
    } finally {
      restoreFocus.current = true
      setOpen(false)
    }
  }

  return <AlertDialog open={open} onOpenChange={(next) => !busy && setOpen(next)}>
    <AlertDialogTrigger asChild>
      <Button
        ref={triggerRef}
        variant={requeue ? "outline" : "ghost"}
        size="sm"
        disabled={busy}
        aria-label={requeue
          ? `放弃 ${result.assetKey} 的隔离结果并重新生成`
          : `放弃 ${result.assetKey} 的隔离结果且不重试`}
      >{requeue ? <RotateCcw /> : <Ban />}{requeue ? "放弃并重新生成" : "放弃且不重试"}</Button>
    </AlertDialogTrigger>
    <AlertDialogContent>
      <AlertDialogHeader>
        <AlertDialogTitle>{requeue
          ? "放弃这张隔离图片并重新生成？"
          : "放弃本次隔离结果且不重试？"}</AlertDialogTitle>
        <AlertDialogDescription>
          {requeue
            ? <>将永久退休 claim“{result.claimId}”及其写入资格；当前隔离图片不能再写入项目。确认后只为资产“{result.assetKey}”登记一次定向重试，并重新调用 ImageGen。</>
            : <>将永久退休 claim“{result.claimId}”及其写入资格，不会采用隔离图片，也不会重新调用 ImageGen。资产“{result.assetKey}”会在本批按失败关闭；已有旧主图会继续保留。</>}
        </AlertDialogDescription>
      </AlertDialogHeader>
      {busy && <p role="status" aria-live="polite" className="text-sm text-muted-foreground">正在执行已确认的安全处理操作…</p>}
      <AlertDialogFooter>
        <AlertDialogCancel disabled={busy}>返回检查</AlertDialogCancel>
        <AlertDialogAction
          disabled={busy}
          aria-busy={busy}
          className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
          onClick={(event) => void confirm(event)}
        >{busy ? "正在处理…" : requeue ? "确认放弃并重新生成" : "确认放弃且不重试"}</AlertDialogAction>
      </AlertDialogFooter>
    </AlertDialogContent>
  </AlertDialog>
}

function QuarantinedResultCard({ actions, projectIntegrityBlocked, result }: {
  actions: QuarantineActions
  projectIntegrityBlocked: boolean
  result: GenerationQuarantinedResult
}) {
  const titleId = React.useId()
  const reason = quarantineReasonPresentation(result.reasonCode)
  const state = actions.quarantineActionState[result.claimId]
  const busy = state?.busy === true
  const { canDiscard, canRecheck } = quarantineActionAvailability(
    result.availableActions,
    { projectIntegrityBlocked },
  )
  const busyLabel = state?.action === "recheck"
    ? "正在重新检查证据…"
    : state?.action === "discard-requeue"
      ? "正在放弃并登记定向重试…"
      : state?.action === "discard-close"
        ? "正在放弃并关闭本次结果…"
        : ""

  return <article aria-labelledby={titleId} className="rounded-xl border border-warning/35 bg-warning/5 p-4">
    <div className="flex min-w-0 flex-wrap items-start justify-between gap-3">
      <div className="min-w-0 space-y-1">
        <h3 id={titleId} className="flex items-center gap-2 font-semibold">
          <ShieldAlert className="size-4 shrink-0 text-warning" aria-hidden="true" />
          <span className="break-words">{result.assetKey}</span>
        </h3>
        <p className="text-sm font-medium">{reason.title}</p>
        <p className="text-sm leading-relaxed text-muted-foreground">{reason.detail}</p>
        <p className="text-sm leading-relaxed">{result.message}</p>
      </div>
      <Badge variant="outline" className="max-w-full font-mono text-[10px] whitespace-normal break-all">
        {result.reasonCode}
      </Badge>
    </div>

    <dl className="mt-3 grid min-w-0 gap-x-4 gap-y-1 rounded-lg bg-muted/45 px-3 py-2 text-xs sm:grid-cols-[auto_minmax(0,1fr)]">
      <dt className="font-medium text-muted-foreground">Asset</dt>
      <dd className="min-w-0 break-words font-mono">{result.assetKey}</dd>
      <dt className="font-medium text-muted-foreground">Claim</dt>
      <dd className="min-w-0 break-all font-mono">{result.claimId}</dd>
      <dt className="font-medium text-muted-foreground">Execution / lane</dt>
      <dd className="min-w-0 break-all font-mono">{result.executionId} · {result.lane}</dd>
    </dl>

    <div className="mt-4 flex flex-wrap gap-2">
      {canRecheck && <Button
        variant="outline"
        size="sm"
        disabled={busy}
        aria-label={`重新检查 ${result.assetKey} 的隔离证据`}
        onClick={() => void actions.recheckQuarantinedResult(result.claimId)}
      ><RefreshCcw className={busy && state?.action === "recheck" ? "animate-spin motion-reduce:animate-none" : ""} />
        {busy && state?.action === "recheck" ? "正在检查…" : "重新检查证据"}
      </Button>}

      {canDiscard && <QuarantineDiscardDialog
        busy={busy}
        requeue
        result={result}
        onConfirm={() => actions.discardQuarantinedResult(result.claimId, true, true)}
      />}

      {canDiscard && <QuarantineDiscardDialog
        busy={busy}
        requeue={false}
        result={result}
        onConfirm={() => actions.discardQuarantinedResult(result.claimId, false, true)}
      />}
      {projectIntegrityBlocked
        ? <p role="status" className="text-sm font-medium text-destructive">先处理项目正式状态冲突；当前隔离结果仅供查看。</p>
        : !canRecheck && !canDiscard && <p className="text-sm text-muted-foreground">
          当前没有可用的安全处理操作，请保留诊断记录并等待支持。
        </p>}
    </div>

    <p role="status" aria-live="polite" className={busyLabel ? "mt-3 text-xs text-muted-foreground" : "sr-only"}>
      {busyLabel}
    </p>
    {state?.error && <p role="alert" aria-live="assertive" className="mt-3 rounded-lg border border-destructive/35 bg-destructive/5 px-3 py-2 text-sm text-destructive">
      {state.error}
    </p>}
  </article>
}

export function QuarantinedResultsPanel({ actions, run }: {
  actions: QuarantineActions
  run: JsonRecord | null
}) {
  const results = Array.isArray(run?.quarantinedResults)
    ? run.quarantinedResults as GenerationQuarantinedResult[]
    : []
  const projectIntegrityBlocked = run?.projectIntegrityBlocked === true

  if (!projectIntegrityBlocked && results.length === 0) return null

  return <section aria-label="出图安全阻断" className="space-y-3">
    {projectIntegrityBlocked && <div role="alert" className="rounded-xl border border-destructive/40 bg-destructive/5 px-4 py-3">
      <div className="flex items-start gap-3">
        <ShieldAlert className="mt-0.5 size-5 shrink-0 text-destructive" aria-hidden="true" />
        <div className="min-w-0">
          <h2 className="font-semibold">项目正式状态冲突：已进入只读安全阻断</h2>
          <p className="mt-1 text-sm leading-relaxed text-muted-foreground">
            已停止领取新 claim，并禁止新的项目写入、外部资产表替换和项目删除。请先处理正式输出、不可变 Gallery receipt 或项目身份冲突；取消收尾的 60 秒期限不会绕过此阻断。
          </p>
        </div>
      </div>
    </div>}

    {results.length > 0 && <Card className="border-warning/35">
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <CardTitle className="text-base">安全阻断图片</CardTitle>
            <p className="mt-1 text-sm text-muted-foreground">这些结果不算成功、不会进入正式输出或正常图库，也不会自动重新生成。</p>
          </div>
          <Badge variant="secondary">{results.length} 项待处理</Badge>
        </div>
      </CardHeader>
      <CardContent className="grid gap-3">
        {results.map((result) => <QuarantinedResultCard
          key={result.claimId}
          actions={actions}
          projectIntegrityBlocked={projectIntegrityBlocked}
          result={result}
        />)}
      </CardContent>
    </Card>}
  </section>
}
