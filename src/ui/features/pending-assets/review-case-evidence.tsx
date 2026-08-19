import { Badge } from "@/components/ui/badge"
import type { JsonRecord } from "@/features/pending-assets/pending-asset-model"

export function ReviewCaseEvidence({ reviewCase }: { reviewCase: JsonRecord }) {
  const participants = Array.isArray(reviewCase.participants) ? reviewCase.participants : []
  const timeline = Array.isArray(reviewCase.timeline) ? reviewCase.timeline : []
  const conflictFacts = Array.isArray(reviewCase.conflictFacts) ? reviewCase.conflictFacts : []
  const visualDifferences = Array.isArray(reviewCase.visualDifferences) ? reviewCase.visualDifferences : []
  const evidence = Array.isArray(reviewCase.evidence) ? reviewCase.evidence : []
  const nameChain = Array.isArray(reviewCase.nameChain) ? reviewCase.nameChain : []
  return (
    <section aria-labelledby="review-case-question" className="space-y-4 rounded-xl border bg-muted/10 p-4">
      <div>
        <p className="text-[10px] font-semibold uppercase tracking-wide text-primary">需要您判断</p>
        <h2 id="review-case-question" className="mt-1 text-base font-semibold">{reviewCase.question}</h2>
        <p className="mt-2 text-xs leading-relaxed text-muted-foreground">{reviewCase.currentResult}</p>
      </div>
      <div className="grid gap-3 lg:grid-cols-2">
        <div className="rounded-lg border bg-background p-3">
          <p className="text-xs font-semibold">参与对象</p>
          <div className="mt-2 space-y-2">
            {participants.map((participant: JsonRecord) => (
              <div key={String(participant.objectId)} className="flex flex-wrap items-center gap-2 text-xs">
                <Badge variant="outline">{participant.name}</Badge>
                <span className="text-muted-foreground">第 {(participant.episodes ?? []).join("、")} 集</span>
                <span className="text-muted-foreground">{(participant.presenceModes ?? []).join(" / ")}</span>
              </div>
            ))}
          </div>
        </div>
        <div className="rounded-lg border bg-background p-3">
          <p className="text-xs font-semibold">称呼链</p>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {nameChain.length
              ? nameChain.map((name: string) => <Badge key={name} variant="secondary">{name}</Badge>)
              : <span className="text-xs text-muted-foreground">没有可用称呼链</span>}
          </div>
        </div>
      </div>
      {timeline.length > 0 && (
        <div className="rounded-lg border bg-background p-3">
          <p className="text-xs font-semibold">出现时序</p>
          <div className="mt-2 space-y-1 text-xs text-muted-foreground">
            {timeline.map((entry: JsonRecord) => (
              <p key={String(entry.objectId)}><span className="font-medium text-foreground">{entry.name}</span>：第 {(entry.episodes ?? []).join("、")} 集 · {(entry.presenceModes ?? []).join(" / ") || "仅事实提及"}</p>
            ))}
          </div>
        </div>
      )}
      {(conflictFacts.length > 0 || visualDifferences.length > 0) && (
        <div className="grid gap-3 lg:grid-cols-2">
          <div className="rounded-lg border border-warning/35 bg-warning/5 p-3">
            <p className="text-xs font-semibold">冲突或不足</p>
            <ul className="mt-2 space-y-1 text-xs text-muted-foreground">
              {conflictFacts.map((fact: JsonRecord, index: number) => <li key={index}>· {fact.reason}</li>)}
              {!conflictFacts.length && <li>· 没有硬冲突</li>}
            </ul>
          </div>
          <div className="rounded-lg border bg-background p-3">
            <p className="text-xs font-semibold">视觉差异</p>
            <ul className="mt-2 space-y-1 text-xs text-muted-foreground">
              {visualDifferences.map((difference: JsonRecord) => (
                <li key={String(difference.objectId)}>· {difference.name ?? difference.objectId}：{(difference.facts ?? []).join("；")}</li>
              ))}
              {!visualDifferences.length && <li>· 没有明确视觉差异</li>}
            </ul>
          </div>
        </div>
      )}
      <details className="rounded-lg border bg-background p-3">
        <summary className="cursor-pointer text-xs font-semibold">展开原文证据（{evidence.length} 条）</summary>
        <div className="mt-3 space-y-2">
          {evidence.map((item: JsonRecord) => (
            <blockquote key={String(item.blockId)} className="border-l-2 pl-3 text-xs leading-relaxed">
              <p className="font-mono text-[10px] text-muted-foreground">第 {item.episode} 集 · {item.sceneId} · {item.blockId}</p>
              <p className="mt-1 whitespace-pre-wrap">{item.text}</p>
            </blockquote>
          ))}
          {!evidence.length && <p className="text-xs text-muted-foreground">该案件只有结构化冲突事实，没有可展开的原文块。</p>}
        </div>
      </details>
    </section>
  )
}
