import * as React from "react"
import { createPortal } from "react-dom"
import { ArrowLeft } from "lucide-react"
import { Button } from "@/components/ui/button"
import type { Evidence, ProductionWorkbenchAsset, ReviewSide } from "./production-workbench-types"
import "./production-evidence-reader.css"

export type EvidenceReaderKind = "identity" | "occurrences" | "visual" | "setting" | "importance" | "notes"
export type EvidenceReaderTarget = { aliasName: string }
export type OpenEvidenceReader = (kind: EvidenceReaderKind, target?: EvidenceReaderTarget) => void
export type EvidenceReaderSide = Pick<ProductionWorkbenchAsset, "key" | "assetName" | "scriptSetting" | "visualDescription" | "scriptSettingEvidence" | "identityFacts" | "relationships" | "occurrences" | "scriptEvidence" | "importance" | "importanceEvidence">
  & Partial<Pick<ReviewSide, "identityEvidence" | "identityEvidenceUnavailableReason" | "aliases">>
  & { productionNotes?: string }
const labels: Record<EvidenceReaderKind, string> = { identity: "身份与原文", occurrences: "出场事实", visual: "造型描述", setting: "剧本设定", importance: "重要性依据", notes: "制作说明" }

function ReadingPassages({ items, empty, highlighted = false }: { items: Evidence[]; empty: string; highlighted?: boolean }) {
  if (!items.length) return <p className="text-sm leading-7 text-muted-foreground">{empty}</p>
  return <div className="space-y-8">{items.map((item, index) => <section key={`${index}:${item.episodeIndex}`} className="space-y-2">
    <h3 className="text-xs font-medium text-muted-foreground">{item.location || [item.episodeIndex && `第 ${item.episodeIndex} 集`, item.sceneIndex && `第 ${item.sceneIndex} 场`].filter(Boolean).join(" · ") || "已保存原文"}</h3>
    <p className="whitespace-pre-wrap break-words text-base leading-8">{highlighted ? <mark className="rounded-sm bg-primary/20 text-foreground">{item.text}</mark> : item.text}</p>
  </section>)}</div>
}

function ReadingPane({ side, initialKind, target, includeProduction, placement, scope, paired, onClose }: {
  side: EvidenceReaderSide; initialKind: EvidenceReaderKind; target?: EvidenceReaderTarget; includeProduction: boolean; placement: "left" | "right"; scope: "window" | "workspace"; paired: boolean; onClose: () => void
}) {
  const [kind, setKind] = React.useState(initialKind)
  const [episode, setEpisode] = React.useState("")
  const scroll = React.useRef<HTMLDivElement>(null)
  const aliasTarget = React.useRef<HTMLElement>(null)
  React.useEffect(() => {
    if (kind === "identity" && target && aliasTarget.current) {
      aliasTarget.current.scrollIntoView({ block: "start" })
      aliasTarget.current.focus({ preventScroll: true })
    } else if (scroll.current) scroll.current.scrollTop = 0
  }, [kind, episode, target])
  const kinds: EvidenceReaderKind[] = includeProduction ? ["identity", "occurrences", "visual", "setting", "importance", "notes"] : ["identity", "occurrences", "visual", "setting"]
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
      <div className="w-full min-w-0 space-y-8 pb-8">
        {kind === "identity" && <>
          {(side.identityFacts ?? []).map((fact, index) => <section key={`identity-fact-${index}`} className="space-y-4"><h3 className="text-sm font-semibold">身份：{fact.statement}</h3>{fact.qualification && <p className="whitespace-pre-wrap text-sm text-muted-foreground">{fact.qualification}</p>}<ReadingPassages items={fact.evidence} empty="尚无已保存的身份事实依据。" /></section>)}
          {(side.relationships ?? []).map((fact, index) => <section key={`relationship-${index}`} className="space-y-4"><h3 className="text-sm font-semibold">与{fact.targetName}的关系：是对方的{fact.relation}</h3>{!fact.targetEntityId && <p className="text-sm text-muted-foreground">另一方实体尚未确认，保留原文指称。</p>}{fact.qualification && <p className="whitespace-pre-wrap text-sm text-muted-foreground">{fact.qualification}</p>}<ReadingPassages items={fact.evidence} empty="尚无已保存的关系依据。" /></section>)}
          <ReadingPassages items={identities} empty={side.identityEvidenceUnavailableReason || "尚无已保存的身份与称呼原文。"} />
          {(side.aliases ?? []).filter((alias) => alias.evidence.length || alias.name === target?.aliasName).map((alias, index) => <section key={`${index}:${alias.name}`} ref={alias.name === target?.aliasName ? aliasTarget : undefined} tabIndex={alias.name === target?.aliasName ? -1 : undefined} aria-label={`${alias.name} 的原文依据`} className="space-y-4 scroll-mt-4 rounded-md focus-visible:outline-2 focus-visible:outline-ring"><h3 className="text-sm font-semibold">原文称呼：{alias.name}</h3><ReadingPassages items={alias.evidence} empty="尚无已保存的称呼依据。" highlighted={alias.name === target?.aliasName} /></section>)}
        </>}
        {kind === "occurrences" && <ReadingPassages items={occurrences} empty={episode ? "这一集没有已保存的出场事实。" : "尚无已保存的逐次出场事实。"} />}
        {kind === "visual" && <>
          <p className="whitespace-pre-wrap break-words text-base leading-8">{(side.visualDescription ?? side.scriptSetting) || "剧本未明示"}</p>
          <ReadingPassages items={side.scriptEvidence} empty="尚无已保存的视觉原文依据。" />
        </>}
        {kind === "setting" && <>
          <p className="whitespace-pre-wrap break-words text-base leading-8">{(side.visualDescription ?? side.scriptSetting) || "剧本未明示"}</p>
          <ReadingPassages items={side.scriptEvidence} empty="尚无已保存的设定原文依据。" />
        </>}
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
  side: EvidenceReaderSide; placement?: "left" | "right"; scope?: "window" | "workspace"; paired?: boolean; includeProduction?: boolean; children: (onRead: OpenEvidenceReader) => React.ReactNode
}) {
  const [kind, setKind] = React.useState<EvidenceReaderKind | null>(null)
  const [target, setTarget] = React.useState<EvidenceReaderTarget | undefined>()
  const [host, setHost] = React.useState<HTMLElement | null>(null)
  const origin = React.useRef<HTMLDivElement>(null)
  const trigger = React.useRef<HTMLElement | null>(null)
  const open: OpenEvidenceReader = (next, nextTarget) => {
    trigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setHost(origin.current?.closest<HTMLElement>(scope === "workspace" ? "[data-evidence-workspace]" : '[role="dialog"]') ?? document.body)
    setKind(next)
    setTarget(nextTarget)
  }
  const close = () => {
    setKind(null)
    requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }))
  }
  return <div ref={origin} className="min-w-0 self-start" data-evidence-side={side.key}>
    <div inert={kind !== null} aria-hidden={kind !== null ? true : undefined}>{children(open)}</div>
    {kind && host && createPortal(<ReadingPane side={side} initialKind={kind} target={target} includeProduction={includeProduction} placement={placement} scope={scope} paired={paired} onClose={close} />, host)}
  </div>
}
