import * as React from "react"
import { ChevronDown, FileText, MapPin, Shirt, Trash2, UserRound, type LucideIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import type { Evidence, ReviewSide } from "./production-workbench-types"

function EvidenceRows({ items, empty }: { items: Evidence[]; empty: string }) {
  return !items.length ? <p className="text-xs leading-6 text-muted-foreground">{empty}</p> : <div className="max-h-[min(28rem,50dvh)] space-y-3 overflow-y-auto pr-1">
    {items.map((item, index) => <blockquote key={`${index}:${item.episodeIndex}`} className="border-l-2 border-border pl-3">
      <p className="mb-1 text-[11px] text-muted-foreground">{item.location || [item.episodeIndex && `第 ${item.episodeIndex} 集`, item.sceneIndex && `第 ${item.sceneIndex} 场`].filter(Boolean).join(" · ") || "已保存原文"}</p>
      <p className="whitespace-pre-wrap break-words text-sm leading-7">{item.text}</p>
    </blockquote>)}
  </div>
}

function EvidenceDisclosure({ title, count, icon: Icon, children }: { title: string; count?: number; icon: LucideIcon; children: React.ReactNode }) {
  return <details className="group border-t border-border/70">
    <summary className="flex cursor-pointer list-none items-center gap-2.5 py-3.5 text-sm focus-visible:rounded-lg focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
      <Icon className="size-4 shrink-0 text-muted-foreground" /><span className="min-w-0 flex-1 break-words font-medium">{title}</span>
      {count !== undefined && <span className="rounded-md bg-muted px-2 py-0.5 text-[11px] tabular-nums text-muted-foreground">{count} 条</span>}
      <ChevronDown className="size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 group-open:rotate-180 motion-reduce:transition-none" />
    </summary>
    <div className="space-y-3 pb-4 pl-6.5">{children}</div>
  </details>
}

export function IdentityReviewSide({ side, role = "comparison", onDelete, busy = false }: { side: ReviewSide; role?: "subject" | "comparison"; onDelete?: () => void; busy?: boolean }) {
  const [episode, setEpisode] = React.useState("all")
  React.useEffect(() => setEpisode("all"), [side.key])
  const episodes = [...new Set(side.occurrences.map((item) => item.episodeIndex).filter((value): value is number => typeof value === "number"))].sort((a, b) => a - b)
  const occurrences = episode === "all" ? side.occurrences : side.occurrences.filter((item) => String(item.episodeIndex) === episode)
  const aliases = (side.aliases ?? []).filter((item) => item.evidence.length > 0)
  const roleName = role === "subject" ? "正在处理" : "对照对象"
  return <article className="min-w-0 px-4 pb-1 pt-4 sm:px-5 sm:pt-5" aria-label={`${roleName}：${side.assetName}`}>
    <header className="mb-5 space-y-2.5 [&>div:first-child]:min-h-7">
      <div className="flex flex-wrap items-center gap-2"><span className={`inline-flex items-center gap-1.5 text-[11px] font-medium ${role === "subject" ? "text-primary" : "text-muted-foreground"}`}><span className={`size-1.5 rounded-full ${role === "subject" ? "bg-primary" : "bg-muted-foreground/50"}`} />{roleName}</span><span className="text-[11px] text-muted-foreground/70">身份待核对</span>{role === "subject" && onDelete && <Button type="button" variant="ghost" size="sm" className="ml-auto h-7 gap-1 px-2 text-xs text-muted-foreground hover:text-destructive" disabled={busy} onClick={onDelete}><Trash2 className="size-3.5" />删除此项</Button>}</div>
      <h2 className="break-words text-lg font-semibold leading-7">{side.assetName}</h2>
      {side.observedName && <p className="text-xs text-muted-foreground">提取的称呼：<span className="text-foreground/80">{side.observedName}</span></p>}
      {role !== "subject" && !side.draftAssetId && <p className="text-xs text-muted-foreground">历史来源 · 不修改来源资料</p>}
    </header>
    {side.identityEvidenceUnavailableReason && <p className="mb-4 text-xs leading-6 text-muted-foreground">{side.identityEvidenceUnavailableReason}</p>}
    {aliases.length > 0 && <EvidenceDisclosure title="原文中的其他称呼" count={aliases.length} icon={UserRound}>{aliases.map((alias, index) => <section key={`${index}:${alias.name}`} className="space-y-2"><h3 className="text-sm font-medium">{alias.name}</h3><EvidenceRows items={alias.evidence} empty="尚无称呼依据。" /></section>)}</EvidenceDisclosure>}
    <EvidenceDisclosure title="身份与称呼原文" count={side.identityEvidence?.length ?? 0} icon={FileText}><EvidenceRows items={side.identityEvidence ?? []} empty="原记录尚无已核验的身份与称呼原文。" /></EvidenceDisclosure>
    <EvidenceDisclosure title="出场事实" count={side.occurrences.length} icon={MapPin}>
      {episodes.length > 1 && <label className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">出场集数<select aria-label={`${side.assetName} 出场集数`} className="min-h-8 max-w-full rounded-lg border bg-background px-2 text-xs text-foreground" value={episode} onChange={(event) => setEpisode(event.target.value)}><option value="all">全部集数 · {side.occurrences.length} 条</option>{episodes.map((value) => <option key={value} value={String(value)}>第 {value} 集 · {side.occurrences.filter((item) => item.episodeIndex === value).length} 条</option>)}</select></label>}
      <EvidenceRows items={occurrences} empty="尚无已保存的逐次出场事实。" />
    </EvidenceDisclosure>
    <EvidenceDisclosure title="造型描述" icon={Shirt}><p className="max-h-[min(20rem,40dvh)] overflow-y-auto whitespace-pre-wrap break-words text-sm leading-7">{side.scriptSetting || "尚无已保存的造型描述。"}</p></EvidenceDisclosure>
  </article>
}
