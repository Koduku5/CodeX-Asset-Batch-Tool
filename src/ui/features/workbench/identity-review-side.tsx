import * as React from "react"
import { Badge } from "@/components/ui/badge"
import { EvidenceList } from "./production-workbench-evidence"
import type { ReviewSide } from "./production-workbench-types"

export function IdentityReviewSide({ side }: { side: ReviewSide }) {
  const [episode, setEpisode] = React.useState("all")
  React.useEffect(() => setEpisode("all"), [side.key])
  const episodes = [...new Set(side.occurrences.map((item) => item.episodeIndex).filter((value): value is number => typeof value === "number"))].sort((a, b) => a - b)
  const occurrences = episode === "all" ? side.occurrences : side.occurrences.filter((item) => String(item.episodeIndex) === episode)
  const aliases = (side.aliases ?? []).filter((item) => item.evidence.length > 0)
  return <article className="min-w-0 space-y-5 p-4 sm:p-5" aria-label={`${side.assetName} 身份核对资料`}>
    <header className="space-y-2"><div className="flex flex-wrap items-center gap-2"><h2 className="text-xl font-semibold">{side.assetName}</h2><Badge variant="outline">身份待核对</Badge></div>
      {side.observedName && <p className="text-sm">提取的称呼：{side.observedName}</p>}
    </header>
    {side.identityEvidenceUnavailableReason && <p className="rounded-lg border p-3 text-sm text-muted-foreground">{side.identityEvidenceUnavailableReason}</p>}
    {aliases.length > 0 && <section className="space-y-3" aria-label="有原文依据的别名"><h3 className="font-semibold">原文中的其他称呼</h3>{aliases.map((alias, index) => <EvidenceList key={`${index}:${alias.name}`} title={alias.name} items={alias.evidence} empty="尚无称呼依据。" />)}</section>}
    <EvidenceList title="身份与称呼原文" items={side.identityEvidence ?? []} empty="原记录尚无已核验的身份与称呼原文。" />
    <section className="space-y-3" aria-label="全部出场记录">
      {episodes.length > 1 && <label className="flex flex-wrap items-center gap-2 text-sm">查看出场集数<select aria-label={`${side.assetName} 出场集数`} className="min-h-9 rounded-lg border bg-background px-3 text-sm" value={episode} onChange={(event) => setEpisode(event.target.value)}><option value="all">全部集数 · {side.occurrences.length} 条</option>{episodes.map((value) => <option key={value} value={String(value)}>第 {value} 集 · {side.occurrences.filter((item) => item.episodeIndex === value).length} 条</option>)}</select></label>}
      <EvidenceList title="出场事实" items={occurrences} empty="尚无已保存的逐次出场事实。" />
    </section>
    <details className="rounded-lg border p-3"><summary className="cursor-pointer text-sm font-semibold">造型描述</summary><p className="mt-3 max-h-[min(20rem,40dvh)] overflow-y-auto whitespace-pre-wrap break-words text-sm leading-7">{side.scriptSetting || "尚无已保存的造型描述。"}</p></details>
  </article>
}
