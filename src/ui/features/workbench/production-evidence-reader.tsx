import * as React from "react"
import { createPortal } from "react-dom"
import { ArrowLeft } from "lucide-react"
import { Button } from "@/components/ui/button"
import type { Evidence, ProductionWorkbenchAsset, ReviewSide } from "./production-workbench-types"
import "./production-evidence-reader.css"

export type EvidenceReaderKind = "identity" | "occurrences" | "visual" | "importance" | "notes"
export type EvidenceReaderSide = Pick<ProductionWorkbenchAsset, "key" | "assetName" | "scriptSetting" | "occurrences" | "scriptEvidence" | "importance" | "importanceEvidence">
  & Partial<Pick<ReviewSide, "identityEvidence" | "identityEvidenceUnavailableReason" | "aliases">>
  & { productionNotes?: string }
const labels: Record<EvidenceReaderKind, string> = { identity: "身份与原文", occurrences: "出场事实", visual: "造型描述", importance: "重要性依据", notes: "制作说明" }

function ReadingPassages({ items, empty }: { items: Evidence[]; empty: string }) {
  if (!items.length) return <p className="text-sm leading-7 text-muted-foreground">{empty}</p>
  return <div className="space-y-8">{items.map((item, index) => <section key={`${index}:${item.episodeIndex}`} className="space-y-2">
    <h3 className="text-xs font-medium text-muted-foreground">{item.location || [item.episodeIndex && `第 ${item.episodeIndex} 集`, item.sceneIndex && `第 ${item.sceneIndex} 场`].filter(Boolean).join(" · ") || "已保存原文"}</h3>
    <p className="whitespace-pre-wrap break-words text-base leading-8">{item.text}</p>
  </section>)}</div>
}

function ReadingPane({ side, initialKind, includeProduction, placement, scope, paired, onClose }: {
  side: EvidenceReaderSide; initialKind: EvidenceReaderKind; includeProduction: boolean; placement: "left" | "right"; scope: "window" | "workspace"; paired: boolean; onClose: () => void
}) {
  const [kind, setKind] = React.useState(initialKind)
  const [episode, setEpisode] = React.useState("")
  const scroll = React.useRef<HTMLDivElement>(null)
  React.useEffect(() => { if (scroll.current) scroll.current.scrollTop = 0 }, [kind, episode])
  const kinds: EvidenceReaderKind[] = includeProduction ? ["identity", "occurrences", "visual", "importance", "notes"] : ["identity", "occurrences", "visual"]
  const occurrences = episode ? side.occurrences.filter((item) => item.episodeIndex === Number(episode)) : side.occurrences
  const identities = side.identityEvidence ?? []
  return <section className={`evidence-reading-pane evidence-reading-pane-${placement} evidence-reading-pane-${scope} ${paired ? "is-paired" : ""} studio-control-theme studio-workspace-theme dark flex min-w-0 flex-col overflow-hidden border bg-card text-foreground`} aria-label={`${side.assetName} 阅读区`} onKeyDown={(event) => {
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onClose() }
  }}>
    <header className="shrink-0 space-y-3 border-b bg-card/40 px-5 py-4">
      <div className="flex items-start justify-between gap-3"><h2 className="break-words text-lg font-semibold">{side.assetName}</h2><Button autoFocus variant="ghost" size="sm" className="shrink-0" aria-label={`收起${side.assetName}阅读`} onClick={onClose}><ArrowLeft className="size-4" />返回资料</Button></div>
      <nav className="evidence-reader-kinds flex flex-wrap gap-1" aria-label={`${side.assetName} 阅读内容`}>{kinds.map((value) => <Button key={value} variant="ghost" size="sm" aria-pressed={kind === value} onClick={() => setKind(value)}>{labels[value]}</Button>)}</nav>
      {kind === "occurrences" && <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground"><span>共 {side.occurrences.length} 条出场</span><label className="flex items-center gap-2">按集查看<input aria-label={`${side.assetName} 出场集数`} type="number" min="1" placeholder="全部" className="h-8 w-20 rounded-md border bg-background px-2 text-foreground" value={episode} onChange={(event) => setEpisode(event.target.value)} /></label>{episode && <Button size="sm" variant="ghost" onClick={() => setEpisode("")}>显示全部</Button>}</div>}
    </header>
    <div ref={scroll} tabIndex={0} role="region" aria-label={`${side.assetName} ${labels[kind]}正文`} className="studio-work-surface min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-6 focus-visible:outline-2 focus-visible:outline-ring sm:px-7">
      <div className="mx-auto max-w-prose space-y-8 pb-8">
        {kind === "identity" && <>
          <ReadingPassages items={identities} empty={side.identityEvidenceUnavailableReason || "尚无已保存的身份与称呼原文。"} />
          {(side.aliases ?? []).filter((alias) => alias.evidence.length).map((alias, index) => <section key={`${index}:${alias.name}`} className="space-y-4"><h3 className="text-sm font-semibold">原文称呼：{alias.name}</h3><ReadingPassages items={alias.evidence} empty="尚无原文。" /></section>)}
        </>}
        {kind === "occurrences" && <ReadingPassages items={occurrences} empty={episode ? "这一集没有已保存的出场事实。" : "尚无已保存的逐次出场事实。"} />}
        {kind === "visual" && <p className="whitespace-pre-wrap break-words text-base leading-8">{side.scriptSetting || "尚无已保存的造型描述。"}</p>}
        {kind === "importance" && <>
          {side.importance.reason && <section className="space-y-2"><h3 className="text-sm font-semibold">为什么重要</h3><p className="whitespace-pre-wrap break-words text-base leading-8">{side.importance.reason}</p></section>}
          {side.importance.focus && <section className="space-y-2"><h3 className="text-sm font-semibold">制作关注点</h3><p className="whitespace-pre-wrap break-words text-base leading-8">{side.importance.focus}</p></section>}
          <ReadingPassages items={side.importanceEvidence} empty="尚无已保存的重要性支撑原文。" />
        </>}
        {kind === "notes" && <p className="whitespace-pre-wrap break-words text-base leading-8">{side.productionNotes || "尚未生成制作说明。"}</p>}
      </div>
    </div>
  </section>
}

export function ProductionEvidenceSide({ side, placement = "right", scope = "window", paired = false, includeProduction = false, children }: {
  side: EvidenceReaderSide; placement?: "left" | "right"; scope?: "window" | "workspace"; paired?: boolean; includeProduction?: boolean; children: (onRead: (kind: EvidenceReaderKind) => void) => React.ReactNode
}) {
  const [kind, setKind] = React.useState<EvidenceReaderKind | null>(null)
  const [host, setHost] = React.useState<HTMLElement | null>(null)
  const origin = React.useRef<HTMLDivElement>(null)
  const trigger = React.useRef<HTMLElement | null>(null)
  const open = (next: EvidenceReaderKind) => {
    trigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setHost(origin.current?.closest<HTMLElement>(scope === "workspace" ? "[data-evidence-workspace]" : '[role="dialog"]') ?? document.body)
    setKind(next)
  }
  const close = () => {
    setKind(null)
    requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }))
  }
  return <div ref={origin} className="min-w-0 self-start" data-evidence-side={side.key}>
    <div inert={kind !== null} aria-hidden={kind !== null ? true : undefined}>{children(open)}</div>
    {kind && host && createPortal(<ReadingPane side={side} initialKind={kind} includeProduction={includeProduction} placement={placement} scope={scope} paired={paired} onClose={close} />, host)}
  </div>
}
