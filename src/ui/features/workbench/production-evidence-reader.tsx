import * as React from "react"
import { ArrowLeft } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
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

function ReadingPane({ side, initialKind, includeProduction, hiddenOnMobile }: {
  side: EvidenceReaderSide; initialKind: EvidenceReaderKind; includeProduction: boolean; hiddenOnMobile: boolean
}) {
  const [kind, setKind] = React.useState(initialKind)
  const [episode, setEpisode] = React.useState("")
  const scroll = React.useRef<HTMLDivElement>(null)
  React.useEffect(() => { if (scroll.current) scroll.current.scrollTop = 0 }, [kind, episode])
  const kinds: EvidenceReaderKind[] = includeProduction ? ["identity", "occurrences", "visual", "importance", "notes"] : ["identity", "occurrences", "visual"]
  const occurrences = episode ? side.occurrences.filter((item) => item.episodeIndex === Number(episode)) : side.occurrences
  const identities = side.identityEvidence ?? []
  return <section className={`min-h-0 min-w-0 flex-col overflow-hidden ${hiddenOnMobile ? "hidden md:flex" : "flex"}`} aria-label={`${side.assetName} 阅读区`}>
    <header className="shrink-0 space-y-3 border-b bg-card/40 px-5 py-4">
      <h2 className="break-words text-lg font-semibold">{side.assetName}</h2>
      <nav className="evidence-reader-kinds flex flex-wrap gap-1" aria-label={`${side.assetName} 阅读内容`}>{kinds.map((value) => <Button key={value} variant="ghost" size="sm" aria-pressed={kind === value} onClick={() => setKind(value)}>{labels[value]}</Button>)}</nav>
      {kind === "occurrences" && <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground"><span>共 {side.occurrences.length} 条出场</span><label className="flex items-center gap-2">按集查看<input aria-label={`${side.assetName} 出场集数`} type="number" min="1" placeholder="全部" className="h-8 w-20 rounded-md border bg-background px-2 text-foreground" value={episode} onChange={(event) => setEpisode(event.target.value)} /></label>{episode && <Button size="sm" variant="ghost" onClick={() => setEpisode("")}>显示全部</Button>}</div>}
    </header>
    <div ref={scroll} tabIndex={0} role="region" aria-label={`${side.assetName} ${labels[kind]}正文`} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-6 focus-visible:outline-2 focus-visible:outline-ring sm:px-7">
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

export function ProductionEvidenceReader({ sides, initialKind, initialSideKey, includeProduction = false, onClose }: {
  sides: EvidenceReaderSide[]; initialKind: EvidenceReaderKind; initialSideKey?: string; includeProduction?: boolean; onClose: () => void
}) {
  const [mobileSide, setMobileSide] = React.useState(initialSideKey ?? sides[0]?.key)
  return <Dialog open onOpenChange={(open) => { if (!open) onClose() }}><DialogContent className="studio-control-theme dark evidence-reader flex h-dvh max-h-dvh w-screen max-w-none flex-col gap-0 overflow-hidden rounded-none border-0 p-0 sm:p-0" showCloseButton={false}>
    <header className="flex shrink-0 items-center justify-between gap-4 border-b px-5 py-4">
      <div className="space-y-1"><DialogTitle>资料阅读{ sides.length > 1 ? "与对照" : "" }</DialogTitle><DialogDescription>原文按已保存的段落呈现，{sides.length > 1 ? "两侧可独立切换内容和滚动。" : "可切换内容阅读。"}</DialogDescription></div>
      <Button variant="outline" size="sm" onClick={onClose}><ArrowLeft className="size-4" />返回核对</Button>
    </header>
    {sides.length > 1 && <nav className="evidence-reader-kinds flex shrink-0 gap-2 overflow-x-auto border-b p-3 md:hidden" aria-label="选择阅读对象">{sides.map((side) => <Button key={side.key} variant="ghost" size="sm" aria-pressed={mobileSide === side.key} onClick={() => setMobileSide(side.key)}>{side.assetName}</Button>)}</nav>}
    <div className={`grid min-h-0 flex-1 overflow-hidden md:divide-x ${sides.length > 1 ? "md:grid-cols-2" : "grid-cols-1"}`}>
      {sides.map((side) => <ReadingPane key={side.key} side={side} initialKind={initialKind} includeProduction={includeProduction} hiddenOnMobile={sides.length > 1 && side.key !== mobileSide} />)}
    </div>
  </DialogContent></Dialog>
}
