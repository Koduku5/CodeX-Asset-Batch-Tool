import { Badge } from "@/components/ui/badge"
import {
  targetDisplayId,
  targetKindLabel,
  type JsonRecord,
} from "@/features/pending-assets/pending-asset-model"
import { RecordPreview } from "@/features/pending-assets/pending-asset-records"

const RETRIEVAL_CHANNEL_LABELS: Record<string, string> = {
  name_alias: "名称/别名",
  semantic_bridge: "跨集语义补漏",
  residual_target: "脚本有限残余目标",
  structured_enum: "旧版结构化身份锚点",
  regex: "正则特征",
  explicit_identity: "原文明示身份",
}

function EvidencePreview({ title, evidence }: { title: string; evidence: unknown }) {
  const items = Array.isArray(evidence)
    ? evidence.filter((item): item is JsonRecord => Boolean(item && typeof item === "object"))
    : []
  return (
    <div className="rounded-lg border bg-background/70 p-3">
      <p className="text-[10px] font-semibold text-muted-foreground">{title}</p>
      {items.length ? (
        <div className="mt-2 space-y-2">
          {items.map((item, index) => (
            <div key={`${String(item.blockId ?? "evidence")}:${index}`} className="rounded-md bg-muted/30 px-2.5 py-2">
              <p className="font-mono text-[9px] text-muted-foreground">{String(item.blockId ?? "未知证据块")}</p>
              <p className="mt-1 whitespace-pre-wrap break-words text-[11px] leading-relaxed">{String(item.text ?? "")}</p>
            </div>
          ))}
        </div>
      ) : <p className="mt-2 text-[11px] text-muted-foreground">案件包没有可展示的原文证据。</p>}
    </div>
  )
}

export function IdentityCaseComparisons({
  current,
  comparisons,
  targets,
}: {
  current: JsonRecord
  comparisons: JsonRecord[]
  targets: JsonRecord[]
}) {
  return comparisons.map((comparison) => {
    const formalTarget = targets.find((target) => target.targetKind === "asset"
      && target.assetId === comparison.assetId) ?? null
    const sharedValues = Array.isArray(comparison.sharedValues)
      ? comparison.sharedValues.map(String).filter(Boolean)
      : []
    const channels = Array.isArray(comparison.retrievalChannels)
      ? comparison.retrievalChannels
          .map((item: JsonRecord) => RETRIEVAL_CHANNEL_LABELS[String(item?.channel ?? "")] ?? String(item?.channel ?? ""))
          .filter(Boolean)
      : []
    const caseIds = Array.isArray(comparison.caseIds)
      ? comparison.caseIds.map(String).filter(Boolean)
      : []
    return (
      <div key={String(comparison.candidateId)} className="space-y-3 rounded-xl border bg-muted/10 p-3">
        <div className="flex flex-wrap items-center gap-2">
          {channels.map((value: string) => <Badge key={value} variant="warning">召回通道：{value}</Badge>)}
          {sharedValues.slice(0, 6).map((value: string) => <Badge key={value} variant="outline">共同线索：{value}</Badge>)}
          {caseIds.map((value: string) => <span key={value} className="font-mono text-[9px] text-muted-foreground">{value}</span>)}
        </div>
        <div className="grid gap-3 xl:grid-cols-2">
          <RecordPreview title={`当前候选：${current.candidate}`} category={current.proposedCategory} record={current.draftAsset} sharedValues={sharedValues} tone="pending" />
          <RecordPreview
            title={formalTarget
              ? `召回候选：${comparison.candidate}（已归入 ${formalTarget.assetId}）`
              : `召回候选：${comparison.candidate}`}
            category={formalTarget?.category ?? comparison.category}
            record={formalTarget?.record ?? comparison.draftAsset}
            sharedValues={sharedValues}
            tone="conflict"
          />
        </div>
        <div className="grid gap-3 xl:grid-cols-2">
          <EvidencePreview title={`${current.candidate} 的案件原文`} evidence={comparison.currentEvidence} />
          <EvidencePreview title={`${comparison.candidate} 的案件原文`} evidence={comparison.peerEvidence} />
        </div>
        <p className="text-[10px] leading-relaxed text-muted-foreground">
          {formalTarget
            ? `右侧候选已归入正式资产 ${formalTarget.assetId}，可以在“复用已有形态”中直接选择。`
            : "右侧对象同样尚未形成正式资产，本页先完整展示对比证据，禁止把它伪装成已有正式资产。"}
        </p>
      </div>
    )
  })
}

export function SelectedMergeTargetComparison({
  current,
  target,
  decision,
}: {
  current: JsonRecord
  target: JsonRecord
  decision: string
}) {
  const kind = targetKindLabel(target)
  const id = targetDisplayId(target)
  return (
    <div className="space-y-2 rounded-xl border bg-muted/10 p-3">
      <Badge variant="outline">
        当前手动选择的{kind}{decision === "new_form" ? "实体目标" : "形态目标"} · {id}
      </Badge>
      <div className="grid gap-3 xl:grid-cols-2">
        <RecordPreview title={`当前候选：${current.candidate}`} category={current.proposedCategory} record={current.draftAsset} tone="pending" />
        <RecordPreview title={`${kind}：${target.assetName}`} category={target.category} record={target.record} tone="conflict" />
      </div>
    </div>
  )
}
