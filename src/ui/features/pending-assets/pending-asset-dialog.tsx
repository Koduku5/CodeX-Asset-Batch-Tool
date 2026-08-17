import * as React from "react"
import {
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  GitMerge,
  Layers3,
  LoaderCircle,
  RefreshCw,
  Split,
  Trash2,
} from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Label } from "@/components/ui/label"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import {
  CATEGORY_LABELS,
  SUBJECT_CATEGORIES,
  cloneRecord,
  compatibleTargets,
  decisionResolution,
  editableRecord,
  independentRecord,
  safeMessage,
  targetDisplayId,
  targetKey,
  targetKindLabel,
  type Decision,
  type JsonRecord,
} from "@/features/pending-assets/pending-asset-model"
import {
  IdentityCaseComparisons,
  SelectedMergeTargetComparison,
} from "@/features/pending-assets/pending-asset-comparisons"
import {
  FinalRecordEditor,
  RecordPreview,
} from "@/features/pending-assets/pending-asset-records"
import { cn } from "@/lib/utils"

import { PendingAssetAdapter } from "../../services/pending-asset-adapter.mjs"

const adapter = new PendingAssetAdapter()
export function PendingAssetDialog({
  open,
  onOpenChange,
  projectId,
  projectBusy = false,
  onCommitted,
  onFinalized,
  notify,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  projectId: string | null
  projectBusy?: boolean
  onCommitted: () => void | Promise<void>
  onFinalized?: () => void | Promise<void>
  notify: (message: string, tone?: "good" | "warning" | "error") => void
}) {
  const [state, setState] = React.useState<JsonRecord | null>(null)
  const [selectedId, setSelectedId] = React.useState<string | null>(null)
  const [decision, setDecision] = React.useState<Decision>("")
  const [selectedTargetKey, setSelectedTargetKey] = React.useState("")
  const [finalRecord, setFinalRecord] = React.useState<JsonRecord | null>(null)
  const [loading, setLoading] = React.useState(false)
  const [submitting, setSubmitting] = React.useState(false)
  const [error, setError] = React.useState("")

  const items = Array.isArray(state?.items) ? state.items : []
  const current = items.find((item: JsonRecord) => item.pendingId === selectedId)
    ?? items.find((item: JsonRecord) => item.status === "pending")
    ?? items[0]
    ?? null
  const targets = compatibleTargets(current, Array.isArray(state?.targets) ? state.targets : [])
  const selectedTarget = targets.find((target: JsonRecord) => targetKey(target) === selectedTargetKey) ?? null
  const comparisons = Array.isArray(current?.comparisons)
    ? current.comparisons.filter((item: unknown): item is JsonRecord => Boolean(item && typeof item === "object"))
    : []
  const comparisonAssetIds = new Set(comparisons.map((item: JsonRecord) => String(item.assetId ?? "")).filter(Boolean))
  const conflictIds = Array.isArray(current?.conflicts)
    ? current.conflicts.map((conflict: JsonRecord) => String(conflict?.assetId ?? "")).filter(Boolean)
    : []
  const conflictTargets = targets.filter((target: JsonRecord) => target.targetKind === "asset"
    && conflictIds.includes(String(target.assetId)))
  const anchoredTarget = targets.find((target: JsonRecord) => target.targetKind === "asset"
    && target.assetId === current?.draftAsset?.assetId) ?? null
  const reviewTargets = decision === "merge" && selectedTarget?.targetKind === "asset"
    ? [selectedTarget]
    : conflictTargets
  const selectedOutsideComparisons = (decision === "merge" || decision === "new_form") && selectedTarget
    && (selectedTarget.targetKind === "pending"
      || !comparisonAssetIds.has(String(selectedTarget.assetId)))
    ? selectedTarget
    : null

  const resetEditor = React.useCallback((item: JsonRecord | null, nextState: JsonRecord | null) => {
    setError("")
    const nextTargets = compatibleTargets(item, Array.isArray(nextState?.targets) ? nextState.targets : [])
    const conflictIds = Array.isArray(item?.conflicts)
      ? item.conflicts.map((conflict: JsonRecord) => String(conflict?.assetId ?? "")).filter(Boolean)
      : []
    const savedDecision = item?.status === "resolved" && ["independent", "merge", "new_form", "exclude"].includes(item?.decision)
      ? item.decision as Decision
      : ""
    const savedTargetKey = item?.targetAssetId
      ? `asset:${String(item.targetAssetId)}`
      : item?.targetPendingId ? `pending:${String(item.targetPendingId)}` : ""
    const nextTargetKey = savedTargetKey
      || targetKey(nextTargets.find((target: JsonRecord) => target.targetKind === "asset"
        && conflictIds.includes(target.assetId)) ?? nextTargets[0])
    const nextTarget = nextTargets.find((target: JsonRecord) => targetKey(target) === nextTargetKey) ?? null
    setDecision(savedDecision)
    setSelectedTargetKey(nextTargetKey)
    const hasEditableRecord = savedDecision === "independent" || savedDecision === "new_form"
      || (savedDecision === "merge" && nextTarget?.targetKind === "asset")
    setFinalRecord(hasEditableRecord ? editableRecord(item?.finalAsset) : null)
  }, [])

  const load = React.useCallback(async () => {
    if (!projectId) return
    setLoading(true)
    setError("")
    try {
      const next = await adapter.getState({ projectId })
      setState(next)
      const nextItem = next.items.find((item: JsonRecord) => item.status === "pending") ?? next.items[0] ?? null
      setSelectedId(nextItem?.pendingId ?? null)
      resetEditor(nextItem, next)
    } catch (loadError) {
      setError(safeMessage(loadError, "待确认资产读取失败"))
    } finally {
      setLoading(false)
    }
  }, [projectId, resetEditor])

  React.useEffect(() => {
    if (open) void load()
    else {
      setState(null)
      setSelectedId(null)
      resetEditor(null, null)
    }
  }, [load, open, resetEditor])

  const selectItem = (item: JsonRecord) => {
    setSelectedId(item.pendingId)
    resetEditor(item, state)
  }

  const chooseDecision = (next: Exclude<Decision, "">) => {
    if (!current) return
    setDecision(next)
    setError("")
    if (next === "independent") {
      setFinalRecord(independentRecord(current, targets))
    } else if (next === "new_form") {
      setFinalRecord(editableRecord(current.draftAsset))
    } else if (next === "merge") {
      setFinalRecord(selectedTarget?.targetKind === "asset" ? editableRecord(selectedTarget.record) : null)
    } else {
      setFinalRecord(null)
    }
  }

  const changeTarget = (nextKey: string) => {
    setSelectedTargetKey(nextKey)
    const target = targets.find((item: JsonRecord) => targetKey(item) === nextKey) ?? null
    if (decision === "merge") {
      setFinalRecord(target?.targetKind === "asset" ? editableRecord(target.record) : null)
    } else if (decision === "new_form" && !finalRecord) {
      setFinalRecord(editableRecord(current.draftAsset))
    }
  }

  const validate = () => {
    if (!current) return "请选择待确认项"
    if (!decision) return "请选择全新实体、复用已有形态、同实体新形态或排除"
    if ((decision === "merge" || decision === "new_form") && !selectedTarget) return "请选择明确的实体或形态目标"
    const needsFinalRecord = decision === "independent" || decision === "new_form"
      || (decision === "merge" && selectedTarget?.targetKind === "asset")
    if (needsFinalRecord) {
      if (!finalRecord?.assetName?.trim()) return "最终资产名称不能为空"
      if (!finalRecord?.scriptSetting?.trim()) return "最终剧本事实不能为空"
      if (!Number.isSafeInteger(finalRecord?.firstRequiredEpisode) || finalRecord.firstRequiredEpisode < 1) return "首次需求集数必须是正整数"
      if (!Number.isSafeInteger(finalRecord?.firstRequiredOrder) || finalRecord.firstRequiredOrder < 1) return "集内制作顺序必须是正整数"
      if (SUBJECT_CATEGORIES.has(String(decision === "merge" ? selectedTarget?.category : current.proposedCategory))
        && String(finalRecord?.faction ?? "").split("｜").filter((value) => value.trim()).length !== 2) {
        return "角色、生物或群演的阵营必须且只能包含一个“｜”"
      }
      const name = String(finalRecord.assetName).replace(/\s+/gu, "").toLocaleLowerCase()
      const aliases = Array.isArray(finalRecord.aliases) ? finalRecord.aliases : []
      const normalized = aliases.map((value: string) => value.replace(/\s+/gu, "").toLocaleLowerCase())
      if (normalized.includes(name) || new Set(normalized).size !== normalized.length) return "别名不得重复资产名称或彼此重复"
    }
    return ""
  }

  const submit = async () => {
    if (!projectId || !current || !state) return
    const validationError = validate()
    if (validationError) {
      setError(validationError)
      return
    }
    setSubmitting(true)
    setError("")
    try {
      const hasTargetDecision = decision === "merge" || decision === "new_form"
      const targetReference = hasTargetDecision && selectedTarget
        ? selectedTarget.targetKind === "asset"
          ? { targetAssetId: selectedTarget.assetId }
          : { targetPendingId: selectedTarget.pendingId }
        : {}
      const requiresFinalRecord = decision === "independent" || decision === "new_form"
        || (decision === "merge" && selectedTarget?.targetKind === "asset")
      const receipt = await adapter.resolve({
        projectId,
        operation: "save",
        pendingId: current.pendingId,
        decision,
        resolution: decisionResolution(current, decision, selectedTarget),
        expectedSourceManifest: state.sourceManifest,
        expectedWorldOverviewFingerprint: state.worldOverviewFingerprint,
        expectedDecisionRevision: state.decisionRevision,
        ...targetReference,
        ...(requiresFinalRecord ? { finalAsset: finalRecord } : {}),
      })
      const next = await adapter.getState({ projectId })
      setState(next)
      const nextItem = next.items.find((item: JsonRecord) => item.status === "pending")
        ?? next.items.find((item: JsonRecord) => item.pendingId === current.pendingId)
        ?? next.items[0]
        ?? null
      setSelectedId(nextItem?.pendingId ?? null)
      resetEditor(nextItem, next)
      notify(receipt.readyToFinalize
        ? "全部决定已暂存并通过交叉校验；请确认后正式应用。"
        : `本项决定已暂存，还剩 ${receipt.remaining ?? next.pendingCount} 项待确认。`)
      await onCommitted()
    } catch (submitError) {
      setError(safeMessage(submitError, "人工确认提交失败"))
    } finally {
      setSubmitting(false)
    }
  }

  const undo = async () => {
    if (!projectId || !current || !state || current.status !== "resolved") return
    setSubmitting(true)
    setError("")
    try {
      await adapter.resolve({
        projectId,
        operation: "undo",
        pendingId: current.pendingId,
        expectedSourceManifest: state.sourceManifest,
        expectedWorldOverviewFingerprint: state.worldOverviewFingerprint,
        expectedDecisionRevision: state.decisionRevision,
      })
      const next = await adapter.getState({ projectId })
      setState(next)
      const nextItem = next.items.find((item: JsonRecord) => item.pendingId === current.pendingId) ?? null
      setSelectedId(nextItem?.pendingId ?? null)
      resetEditor(nextItem, next)
      notify("本项暂存决定已撤销。")
      await onCommitted()
    } catch (submitError) {
      setError(safeMessage(submitError, "撤销暂存决定失败"))
    } finally {
      setSubmitting(false)
    }
  }

  const finalize = async () => {
    if (!projectId || !state || state.pendingCount !== 0 || state.decidedCount === 0) return
    setSubmitting(true)
    setError("")
    try {
      const receipt = await adapter.resolve({
        projectId,
        operation: "finalize",
        expectedSourceManifest: state.sourceManifest,
        expectedWorldOverviewFingerprint: state.worldOverviewFingerprint,
        expectedDecisionRevision: state.decisionRevision,
      })
      notify(`全部待确认资产已正式应用；纳入 ${receipt.appliedCount ?? 0} 项决定，整理 ${receipt.renumberedCount ?? 0} 个既有编号。`)
      onOpenChange(false)
      await onCommitted()
      await onFinalized?.()
    } catch (submitError) {
      setError(safeMessage(submitError, "正式应用决定集失败"))
    } finally {
      setSubmitting(false)
    }
  }

  const finalCategory = decision === "merge"
    ? String(selectedTarget?.category ?? "")
    : String(current?.proposedCategory ?? "")
  return (
    <Dialog open={open} onOpenChange={(next) => !submitting && onOpenChange(next)}>
      <DialogContent className="grid h-[min(92dvh,56rem)] max-w-[min(96vw,80rem)] grid-rows-[auto_minmax(0,1fr)_auto] overflow-hidden p-0 sm:p-0">
        <DialogHeader className="border-b px-5 py-4 sm:px-6">
          <div className="flex flex-wrap items-center gap-2">
            <DialogTitle>人工确认待定资产</DialogTitle>
            {state && <Badge variant={state.ready ? "warning" : "muted"}>{state.pendingCount} 项待确认</Badge>}
          </div>
          <DialogDescription>
            单集分析已经保留候选事实和首次出现顺序。全部确认完成后，固定脚本才会正式纳入并统一整理资产 ID。
          </DialogDescription>
        </DialogHeader>

        <div className="grid min-h-0 grid-rows-[10rem_minmax(0,1fr)] overflow-hidden lg:grid-cols-[18rem_minmax(0,1fr)] lg:grid-rows-1">
          <aside className="min-h-0 border-b bg-muted/15 lg:border-r lg:border-b-0" aria-label="待确认资产列表">
            <div className="flex items-center justify-between gap-2 border-b px-4 py-3">
              <div>
                <p className="text-xs font-semibold">处理进度</p>
                <p className="mt-0.5 text-[10px] text-muted-foreground">已决定 {state?.decidedCount ?? 0} · 待确认 {state?.pendingCount ?? 0}</p>
              </div>
              <Button variant="ghost" size="icon-sm" onClick={() => void load()} disabled={loading || submitting} aria-label="刷新待确认资产">
                <RefreshCw className={cn(loading && "animate-spin")} />
              </Button>
            </div>
            <ScrollArea className="h-40 lg:h-[calc(min(92dvh,56rem)-9.5rem)]">
              <div className="space-y-1 p-2">
                {items.map((item: JsonRecord, index: number) => (
                  <button
                    key={item.pendingId}
                    type="button"
                    onClick={() => selectItem(item)}
                    aria-current={current?.pendingId === item.pendingId ? "true" : undefined}
                    className={cn(
                      "group flex min-h-16 w-full cursor-pointer select-none items-center gap-2 rounded-lg border border-transparent px-3 py-2 text-left transition-[border-color,background-color,box-shadow] hover:border-primary/25 hover:bg-accent hover:shadow-sm focus-visible:ring-2 focus-visible:ring-ring active:bg-accent/80",
                      current?.pendingId === item.pendingId && "border-primary/40 bg-primary/8 shadow-sm",
                    )}
                  >
                    {item.status === "resolved"
                      ? <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" aria-label="已决定" />
                      : <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" aria-label="待确认" />}
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-xs font-semibold">{index + 1}. {item.candidate}</span>
                      <span className="mt-1 block truncate text-[10px] text-muted-foreground">第 {item.firstRequiredEpisode} 集 · {CATEGORY_LABELS[item.proposedCategory] ?? item.proposedCategory}</span>
                    </span>
                    <ChevronRight className="size-4 shrink-0 text-muted-foreground/60 transition-transform group-hover:translate-x-0.5 group-hover:text-foreground" aria-hidden="true" />
                  </button>
                ))}
                {!loading && !items.length && <p className="px-3 py-8 text-center text-xs text-muted-foreground">没有需要处理的暂存资产</p>}
              </div>
            </ScrollArea>
          </aside>

          <ScrollArea className="min-h-0 h-full">
            <div className="space-y-5 p-4 sm:p-6">
              {loading && !state ? (
                <div className="grid min-h-72 place-items-center text-sm text-muted-foreground"><LoaderCircle className="mr-2 inline size-4 animate-spin" />正在读取待确认资产…</div>
              ) : !current ? (
                <div className="grid min-h-72 place-items-center text-center"><div><CheckCircle2 className="mx-auto size-10 text-success" /><p className="mt-3 text-sm font-semibold">没有待确认资产</p></div></div>
              ) : (
                <>
                  {!state?.ready && (
                    <div role="status" className="rounded-xl border border-info/35 bg-info/8 px-4 py-3 text-xs">
                      需要等待全部单集分析和世界观总览完成后才能提交决定；当前内容可以先查看。
                    </div>
                  )}
                  {projectBusy && (
                    <div role="status" className="rounded-xl border border-warning/35 bg-warning/8 px-4 py-3 text-xs">
                      流水线正在完成当前步骤。可以先查看内容，待任务安全停止后再提交决定。
                    </div>
                  )}
                  <section aria-labelledby="pending-issue-heading" className="space-y-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 id="pending-issue-heading" className="text-base font-semibold">{current.candidate}</h3>
                      <Badge variant="outline">第 {current.firstRequiredEpisode} 集 / 顺序 {current.firstRequiredOrder}</Badge>
                      {current.status === "resolved" && <Badge variant="success">决定已暂存</Badge>}
                    </div>
                    <p className="text-xs leading-relaxed text-muted-foreground">
                      系统通过精确名称/别名、跨集语义补漏或脚本生成的有限残余目标，将可能相关的对象送入同一身份案件。若证据仍不足以自动定案，请核对两侧原文证据和身份事实后再选择处理方式。
                    </p>
                    {anchoredTarget && (
                      <div className="rounded-lg border border-info/35 bg-info/8 px-3 py-2 text-xs leading-relaxed">
                        本草稿关联正式资产 <span className="font-mono">{anchoredTarget.assetId}</span> · {anchoredTarget.assetName}。可以复用该形态，或保留同一实体并新建视觉形态。
                      </div>
                    )}
                  </section>

                  <section aria-labelledby="pending-record-review-heading" className="space-y-3">
                    <div>
                      <h2 id="pending-record-review-heading" className="text-sm font-semibold">身份案件并排对比</h2>
                      <p className="mt-1 text-[11px] text-muted-foreground">左侧是当前待确认候选，右侧是脚本召回的关联候选；下方保留双方进入案件包的原文证据。</p>
                    </div>
                    {comparisons.length ? (
                      <IdentityCaseComparisons current={current} comparisons={comparisons} targets={targets} />
                    ) : reviewTargets.length ? reviewTargets.map((target: JsonRecord) => {
                      const conflict = (current.conflicts ?? []).find((item: JsonRecord) => item.assetId === target.assetId)
                      const sharedValues = conflict?.sharedValue ? [String(conflict.sharedValue)] : []
                      return (
                        <div key={targetKey(target)} className="space-y-2 rounded-xl border bg-muted/10 p-3">
                          <div className="flex flex-wrap items-center gap-2">
                            {sharedValues.map((value) => <Badge key={value} variant="warning">共同召回线索：{value}</Badge>)}
                            <span className="text-[11px] text-muted-foreground">两侧事实可能来自不同集数，仅供核对人物身份，不作为冲突判定。</span>
                          </div>
                          <div className="grid gap-3 xl:grid-cols-2">
                            <RecordPreview title={`当前待确认：${current.candidate}`} category={current.proposedCategory} record={current.draftAsset} sharedValues={sharedValues} tone="pending" />
                            <RecordPreview title={`关联候选：${target.assetName}`} category={target.category} record={target.record} sharedValues={sharedValues} tone="conflict" />
                          </div>
                        </div>
                      )
                    }) : (
                      <RecordPreview title={`当前待确认：${current.candidate}`} category={current.proposedCategory} record={current.draftAsset} />
                    )}
                    {selectedOutsideComparisons && (
                      <SelectedMergeTargetComparison current={current} target={selectedOutsideComparisons} decision={decision} />
                    )}
                  </section>

                  <fieldset className="space-y-3" disabled={submitting || !state?.ready || projectBusy}>
                    <legend className="text-sm font-semibold">选择处理方式</legend>
                    <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-4">
                      <Button variant={decision === "independent" ? "default" : "outline"} className="h-auto min-h-16 justify-start whitespace-normal px-3 py-3 text-left" aria-pressed={decision === "independent"} onClick={() => chooseDecision("independent")}>
                        <Split className="size-4" /><span><span className="block font-semibold">全新实体</span><span className="mt-0.5 block text-[10px] opacity-75">按当前候选建立新实体和新资产</span></span>
                      </Button>
                      <Button variant={decision === "merge" ? "default" : "outline"} className="h-auto min-h-16 justify-start whitespace-normal px-3 py-3 text-left" aria-pressed={decision === "merge"} onClick={() => chooseDecision("merge")}>
                        <GitMerge className="size-4" /><span><span className="block font-semibold">复用已有形态</span><span className="mt-0.5 block text-[10px] opacity-75">归入目标并复用同一视觉资产</span></span>
                      </Button>
                      <Button variant={decision === "new_form" ? "default" : "outline"} className="h-auto min-h-16 justify-start whitespace-normal px-3 py-3 text-left" aria-pressed={decision === "new_form"} onClick={() => chooseDecision("new_form")}>
                        <Layers3 className="size-4" /><span><span className="block font-semibold">同实体新形态</span><span className="mt-0.5 block text-[10px] opacity-75">关联目标实体，按当前候选制作新画面</span></span>
                      </Button>
                      <Button variant={decision === "exclude" ? "destructive" : "outline"} className="h-auto min-h-16 justify-start whitespace-normal px-3 py-3 text-left" aria-pressed={decision === "exclude"} onClick={() => chooseDecision("exclude")}>
                        <Trash2 className="size-4" /><span><span className="block font-semibold">排除</span><span className="mt-0.5 block text-[10px] opacity-75">不建立独立制作资产</span></span>
                      </Button>
                    </div>
                  </fieldset>

                  {(decision === "merge" || decision === "new_form") && (
                    <div className="space-y-2">
                      <Label htmlFor="pending-shape-target">{decision === "merge" ? "复用形态目标" : "所属实体目标"}</Label>
                      <Select value={selectedTargetKey} onValueChange={changeTarget} disabled={submitting}>
                        <SelectTrigger id="pending-shape-target"><SelectValue placeholder="选择正式资产或待应用资产" /></SelectTrigger>
                        <SelectContent>
                          {targets.map((target: JsonRecord) => (
                            <SelectItem key={targetKey(target)} value={targetKey(target)}>
                              {targetKindLabel(target)} · {targetDisplayId(target)} · {target.assetName} · {CATEGORY_LABELS[target.category]}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  )}

                  {finalRecord && (
                    <div className="space-y-3 rounded-xl border-2 border-primary/35 bg-primary/5 p-3">
                      <div className="flex flex-wrap items-start justify-between gap-2 px-1">
                        <div>
                          <p className="text-[10px] font-semibold uppercase tracking-wide text-primary">当前正在编辑</p>
                          <h2 className="mt-1 text-base font-semibold">
                            {decision === "merge"
                              ? `复用结果：${selectedTarget?.assetName ?? "未选择正式资产"}`
                              : decision === "new_form" ? `新视觉形态：${current.candidate}` : `全新实体：${current.candidate}`}
                          </h2>
                          <p className="mt-1 text-xs text-muted-foreground">
                            {decision === "merge"
                              ? `保存后修改的是所选正式资产 ${targetDisplayId(selectedTarget)}，${current.candidate}草稿将归并到该资产。`
                              : decision === "new_form"
                                ? `保存后保留目标实体关系，但使用 ${current.candidate} 的当前草稿建立全新视觉资产，不覆盖目标形态。`
                                : `保存后按 ${current.candidate} 建立全新实体；右侧关联候选不会被修改。`}
                          </p>
                        </div>
                        <Badge variant={decision === "merge" ? "warning" : "success"}>
                          {decision === "merge" ? "复用已有形态" : decision === "new_form" ? "同实体新形态" : "全新实体"}
                        </Badge>
                      </div>
                      <FinalRecordEditor key={`${current.pendingId}:${decision}:${selectedTargetKey}`} record={finalRecord} category={finalCategory} onChange={setFinalRecord} errorId={error ? "pending-decision-error" : undefined} />
                    </div>
                  )}

                  {decision === "merge" && selectedTarget?.targetKind === "pending" && (
                    <div className="rounded-xl border border-info/35 bg-info/8 px-4 py-3 text-xs leading-relaxed">
                      将复用待应用资产 <span className="font-mono">{selectedTarget.pendingId}</span> · {selectedTarget.assetName}。该目标尚未分配正式 assetId，本项不会提交或覆盖 finalAsset；正式应用时由固定脚本绑定到同一个未来资产。
                    </div>
                  )}

                  {current.status === "resolved" && (
                    <div className="rounded-xl border border-success/35 bg-success/8 px-4 py-3 text-xs leading-relaxed">
                      本项决定已暂存。
                    </div>
                  )}
                </>
              )}
            </div>
          </ScrollArea>
        </div>

        <DialogFooter className="relative z-10 border-t bg-background px-5 py-3 sm:px-6">
          <div className="min-w-0 flex-1" aria-live="polite">
            {error && <p id="pending-decision-error" role="alert" className="break-words text-xs text-destructive">{error}</p>}
          </div>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={submitting}>稍后处理</Button>
          {current?.status === "resolved" && (
            <Button variant="outline" onClick={() => void undo()} disabled={!state?.ready || projectBusy || submitting}>撤销本项</Button>
          )}
          <Button onClick={() => void submit()} disabled={!current || !decision || !state?.ready || projectBusy || submitting}>
            {submitting && <LoaderCircle className="animate-spin" />}
            {current?.status === "resolved" ? "更新本项决定" : "暂存本项决定"}
          </Button>
          {state?.pendingCount === 0 && (state?.decidedCount ?? 0) > 0 && (
            <Button onClick={() => void finalize()} disabled={!state?.ready || projectBusy || submitting}>
              {submitting && <LoaderCircle className="animate-spin" />}
              正式应用全部决定
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
