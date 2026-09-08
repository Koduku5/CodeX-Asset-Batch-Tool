import * as React from "react"
import { AssetIdentityEditor } from "./asset-identity-editor"
import { Check, ChevronDown, Merge, RotateCcw, Scissors, Trash2, LoaderCircle } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import type { JsonRecord } from "@/features/workbench/workbench-types"
import type { ScreenplayPipelineController } from "@/features/workbench/use-screenplay-pipeline-controller"
import {
  CATEGORY_LABELS,
  CONFLICT_LABELS,
  record,
  records,
  type ReviewCommand,
} from "@/features/workbench/screenplay-pipeline-model"

function ReviewAssetCard({
  asset,
  candidates,
  conflicts,
  disabled,
  selected,
  onSelectedChange,
  onCommand,
  assets,
  seriesChoices,
}: {
  asset: JsonRecord
  candidates: JsonRecord[]
  conflicts: string[]
  disabled: boolean
  selected: boolean
  onSelectedChange: (selected: boolean) => void
  onCommand: (command: ReviewCommand) => Promise<void>
  assets: JsonRecord[]
  seriesChoices: JsonRecord | null
}) {
  const draftAssetId = String(asset.draftAssetId)
  const currentName = String(asset.assetName ?? "")
  const currentCategory = String(asset.category ?? "characters")
  const [name, setName] = React.useState(currentName)

  React.useEffect(() => setName(currentName), [currentName])

  const splitAssets = candidates.map((candidate, index) => ({
    assetName: String(candidate.proposedName || `${currentName} ${index + 1}`),
    category: String(candidate.category || currentCategory),
    candidateIds: [String(candidate.candidateId)],
  }))

  return (
    <article className="screenplay-review-card p-3">
      <div className="flex flex-wrap items-start gap-3">
        <Checkbox
          checked={selected}
          onCheckedChange={(checked) => onSelectedChange(checked === true)}
          aria-label={`选择${currentName}用于合并`}
          disabled={disabled}
          className="mt-2"
        />
        <div className="min-w-0 flex-1 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <Input
              value={name}
              onChange={(event) => setName(event.target.value)}
              aria-label={`${currentName}的资产名称`}
              disabled={disabled}
              className="h-8 min-w-48 flex-1"
            />
            <select
              value={currentCategory}
              disabled={disabled}
              aria-label={`${currentName}的资产类别`}
              className="h-8 rounded-md border border-input bg-background px-2 text-xs"
              onChange={(event) => void onCommand({
                type: "change_category",
                draftAssetId,
                category: event.target.value,
              })}
            >
              {Object.entries(CATEGORY_LABELS).map(([value, label]) => (
                <option key={value} value={value}>{label}</option>
              ))}
            </select>
          </div>

          <div className="flex flex-wrap gap-1">
            <Badge variant="outline">{CATEGORY_LABELS[currentCategory] ?? currentCategory}</Badge>
            <Badge variant={conflicts.length > 0 ? "warning" : "success"}>
              {conflicts.length > 0
                ? `待确认：${conflicts.map((value) => CONFLICT_LABELS[value] ?? value).join("、")}`
                : "已确认"}
            </Badge>
            <Badge variant="muted">{candidates.length} 条来源候选</Badge>
          </div>

          <details className="group rounded-lg bg-muted/35 px-3 py-2 text-xs">
            <summary className="flex cursor-pointer list-none items-center gap-1 font-medium text-foreground">
              <ChevronDown className="size-3.5 transition-transform group-open:rotate-180" />
              查看跨集来源、剧本设定与关键证据
            </summary>
            <div className="mt-2 space-y-2 text-muted-foreground">
              {candidates.map((candidate) => (
                <div key={String(candidate.candidateId)} className="rounded-md border border-border/60 bg-background/60 p-2">
                  <p className="font-medium text-foreground">
                    第 {String(candidate.episodeIndex ?? "—")} 集 · {String(candidate.proposedName ?? "未命名")}
                  </p>
                  <p className="mt-1 whitespace-pre-wrap">{String(candidate.scriptSetting || "无明确设定")}</p>
                  <p className="mt-1 line-clamp-3">
                    {records(candidate.occurrenceFacts).map((fact) => String(fact.text ?? "")).filter(Boolean).join("；")}
                  </p>
                </div>
              ))}
            </div>
          </details>

          {(asset.identity || assets.some((item) => item.identity)) && <AssetIdentityEditor
            asset={asset} assets={assets} seriesChoices={seriesChoices} disabled={disabled} onCommand={onCommand} />}
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              disabled={disabled || !name.trim() || name.trim() === currentName}
              onClick={() => void onCommand({ type: "rename", draftAssetId, assetName: name.trim() })}
            >
              保存名称
            </Button>
            <Button
              size="sm"
              variant="success"
              disabled={disabled || conflicts.length === 0}
              onClick={() => void onCommand({ type: "confirm", draftAssetId })}
            >
              <Check />确认当前资产
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={disabled || splitAssets.length < 2}
              onClick={() => void onCommand({ type: "split", draftAssetId, assets: splitAssets })}
            >
              <Scissors />按候选拆分
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={disabled}
              className="text-destructive hover:text-destructive"
              onClick={() => void onCommand({ type: "delete", draftAssetId })}
            >
              <Trash2 />删除
            </Button>
          </div>
        </div>
      </div>
    </article>
  )
}

export function ScreenplayReviewWorkspace({ controller }: {
  controller: ScreenplayPipelineController
}) {
  const {
    review, reviewBusy, deliveryBusy, mergeName, setMergeName, mergeAllowed,
    selectedAssetIds, setSelectedAssetIds, mergeSelection, visibleAssets,
    cases, candidateCache, submitReviewCommand, undo, approveReview,
    reviewApproved, stageComplete,
  } = controller
  if (!review) return null

  return (
    <div className="screenplay-review-workspace studio-control-theme studio-workspace-theme dark">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-base font-semibold">人工审核归并结果</h3>
          <p className="mt-1 text-xs text-muted-foreground">确认、改名、改类别、合并、拆分或删除；处理完后确认审核结果，再按卡片依次执行世界观、制作说明和 Excel。</p>
        </div>
        <div className="flex flex-wrap gap-2">
          {review.seriesChoices && <Button variant="outline" size="sm" disabled={reviewBusy || reviewApproved}
            onClick={() => void submitReviewCommand({ type: "refresh_series" })}>刷新历史资产</Button>}
          <Button variant="outline" size="sm" onClick={() => void undo()} disabled={reviewBusy || !record(record(review.draft)?.parentReference)}><RotateCcw />撤销上一步</Button>
        </div>
      </div>

      <div className="screenplay-review-merge flex flex-wrap items-end gap-2">
        <div className="min-w-52 flex-1">
          <label htmlFor="merge-asset-name" className="mb-1 block text-xs font-medium">合并后的名称</label>
          <Input id="merge-asset-name" value={mergeName} onChange={(event) => setMergeName(event.target.value)} placeholder="先勾选至少两个同类别资产" disabled={reviewBusy} />
        </div>
        <Button
          variant="outline"
          disabled={reviewBusy || !mergeAllowed}
          onClick={() => void submitReviewCommand({
            type: "merge",
            draftAssetIds: selectedAssetIds,
            assetName: mergeName.trim(),
          })}
        >
          <Merge />合并所选 {selectedAssetIds.length > 0 ? `(${selectedAssetIds.length})` : ""}
        </Button>
        {mergeSelection.length >= 2 && new Set(mergeSelection.map((asset) => asset.category)).size > 1 && (
          <p className="w-full text-xs text-destructive">不同类别不能直接合并，请先改成同一类别。</p>
        )}
      </div>

      <div className="mt-3 space-y-3">
        {visibleAssets.map((asset) => {
          const ids = Array.isArray(asset.candidateIds) ? asset.candidateIds.map(String) : []
          const relatedCases = cases.filter((item) => (
            Array.isArray(item.candidateIds) && item.candidateIds.some((id) => ids.includes(String(id)))
          ))
          const conflicts = [...new Set(relatedCases.flatMap((item) => (
            Array.isArray(item.conflictTypes) ? item.conflictTypes.map(String) : []
          )))]
          const candidates = ids.map((id) => candidateCache.current.get(id))
            .filter((item): item is JsonRecord => Boolean(item))
          const id = String(asset.draftAssetId)
          return (
            <ReviewAssetCard
              key={id}
              asset={asset}
              assets={records(record(review.draft)?.assets)}
              seriesChoices={record(review.seriesChoices)}
              candidates={candidates}
              conflicts={conflicts}
              disabled={reviewBusy || deliveryBusy}
              selected={selectedAssetIds.includes(id)}
              onSelectedChange={(selected) => setSelectedAssetIds((current) => selected
                ? [...new Set([...current, id])]
                : current.filter((value) => value !== id))}
              onCommand={submitReviewCommand}
            />
          )
        })}
      </div>

      <div className="screenplay-delivery-card">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="font-medium">确认人工审核结果</p>
            <p className="mt-1 text-xs text-muted-foreground">
              {cases.length > 0 ? `还剩 ${cases.length} 个待确认资产。` : "确认后，世界观总览卡片将可以执行。"}
            </p>
          </div>
          <Button variant="success" onClick={() => void approveReview()} disabled={reviewBusy || cases.length > 0 || reviewApproved || stageComplete("analysis")}>
            {reviewBusy ? <LoaderCircle className="animate-spin" /> : <Check />}
            {reviewApproved || stageComplete("analysis") ? "人工审核已确认" : "确认人工审核结果"}
          </Button>
        </div>
      </div>
    </div>
  )
}
