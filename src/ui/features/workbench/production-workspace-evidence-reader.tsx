import * as React from "react"
import { createPortal } from "react-dom"
import { ArrowLeft } from "lucide-react"
import { Button } from "@/components/ui/button"
import type { ProductionEvidenceKind, ProductionWorkbenchWorkspace } from "./production-workbench-types"
import { useProductionEvidence } from "./use-production-evidence"
import "./production-evidence-reader.css"

export type ProductionEvidenceTarget = { groupKey?: string; locationKey?: string }
export type OpenProductionEvidence = (kind: ProductionEvidenceKind, target?: ProductionEvidenceTarget) => void
const labels: Record<ProductionEvidenceKind, string> = {
  identity: "身份与别称", relationships: "关系依据", occurrences: "出场事实",
  visual: "造型依据", setting: "剧本设定", importance: "重要性依据"
}
const kinds = Object.keys(labels) as ProductionEvidenceKind[]

function WorkspaceEvidencePane({ projectId, workspace, initialKind, initialTarget, locateRequest,
  placement, paired, onClose }: {
  projectId: string; workspace: ProductionWorkbenchWorkspace; initialKind: ProductionEvidenceKind
  initialTarget?: ProductionEvidenceTarget; locateRequest: number; placement: "left" | "right"; paired: boolean; onClose: () => void
}) {
  const [kind, setKind] = React.useState(initialKind)
  const [target, setTarget] = React.useState<ProductionEvidenceTarget | undefined>(initialTarget)
  const [internalLocate, setInternalLocate] = React.useState(0)
  const [targetMissing, setTargetMissing] = React.useState(false)
  const [cueKey, setCueKey] = React.useState<string | null>(null)
  const scroll = React.useRef<HTMLDivElement>(null)
  const heading = React.useRef<HTMLElement>(null)
  const itemRefs = React.useRef(new Map<string, HTMLElement>())
  const { page, loading, error, retry, loadMore } = useProductionEvidence(projectId, workspace.key, kind)
  const loadMoreRef = React.useRef(loadMore)
  loadMoreRef.current = loadMore
  React.useEffect(() => { setKind(initialKind); setTarget(initialTarget); setTargetMissing(false) }, [initialKind, initialTarget, locateRequest])
  React.useEffect(() => {
    if (!page || loading) return
    const wanted = target?.locationKey
      ? page.items.find(item => item.locationKey === target.locationKey)
      : target?.groupKey ? page.items.find(item => item.groupKey === target.groupKey) : null
    if (target && !wanted) {
      if (page.nextCursor) { void loadMoreRef.current(); return }
      setTargetMissing(true)
      return
    }
    const node = wanted ? itemRefs.current.get(wanted.locationKey) : heading.current
    if (!node) return
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches
    node.scrollIntoView({ block: "start", behavior: reducedMotion ? "auto" : "smooth" })
    if (!wanted) return
    setCueKey(null)
    const frame = requestAnimationFrame(() => setCueKey(wanted.locationKey))
    const timer = window.setTimeout(() => setCueKey(current => current === wanted.locationKey ? null : current), 1200)
    return () => { cancelAnimationFrame(frame); window.clearTimeout(timer) }
  }, [internalLocate, kind, loading, locateRequest, page, target])
  return <section className={`evidence-reading-pane evidence-reading-pane-${placement} evidence-reading-pane-workspace ${paired ? "is-paired" : ""} studio-control-theme studio-workspace-theme dark flex min-w-0 flex-col overflow-hidden border bg-card text-foreground`}
    aria-label={`${workspace.assetName} 阅读区`} onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onClose() } }}>
    <header ref={heading} className="shrink-0 space-y-3 border-b bg-card/40 px-5 py-4 scroll-mt-0">
      <div className="flex items-start justify-between gap-3"><div><h2 className="break-words text-lg font-semibold">{workspace.assetName}</h2><p className="mt-1 text-xs text-muted-foreground">{labels[kind]} · {page ? `共 ${page.total} 条` : "按需读取"}</p></div>
        <Button autoFocus variant="ghost" size="sm" className="shrink-0" aria-label={`收起${workspace.assetName}阅读`} onClick={onClose}><ArrowLeft className="size-4" />返回资料</Button></div>
      <nav className="evidence-reader-kinds flex flex-wrap gap-1" aria-label={`${workspace.assetName} 阅读内容`}>{kinds.map(value => <Button key={value} variant="ghost" size="sm" aria-pressed={kind === value} onClick={() => { setKind(value); setTarget(undefined); setTargetMissing(false) }}>{labels[value]}</Button>)}</nav>
    </header>
    <div ref={scroll} tabIndex={0} role="region" aria-label={`${workspace.assetName} ${labels[kind]}正文`} className="studio-work-surface min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-6 focus-visible:outline-2 focus-visible:outline-ring sm:px-7">
      {loading && !page && <p role="status" className="text-sm text-muted-foreground">正在读取{labels[kind]}…</p>}
      {error && <div><p role="alert" className="text-sm text-destructive">{error}</p><Button className="mt-3" variant="outline" size="sm" onClick={() => void retry()}>重新读取</Button></div>}
      {targetMissing && !error && <p role="alert" className="mb-4 text-sm text-warning">目标证据已变化或不再存在，请从当前资料重新选择。</p>}
      {page && !error && <div className="space-y-8 pb-8">
        {page.groups.map(group => <section key={group.key} aria-labelledby={`${workspace.key}-${group.key}`} className="space-y-4">
          <div><h3 id={`${workspace.key}-${group.key}`} className="text-sm font-semibold">{group.label}</h3>{group.description && <p className="mt-1 whitespace-pre-wrap text-sm leading-6 text-muted-foreground">{group.description}</p>}<p className="mt-1 text-xs text-muted-foreground">{group.count} 条依据</p></div>
          {page.items.filter(item => item.groupKey === group.key).map(item => <article key={item.locationKey}
            ref={node => { if (node) itemRefs.current.set(item.locationKey, node); else itemRefs.current.delete(item.locationKey) }}
            data-evidence-location={item.locationKey} className={`evidence-anchor-target relative isolate space-y-2 scroll-mt-4 rounded-md p-2 ${cueKey === item.locationKey ? "is-located" : ""}`}>
            <h4 className="text-xs font-medium text-muted-foreground"><button type="button" className="production-evidence-link rounded-sm text-left" aria-label={`定位证据：${item.location || item.locationKey}`}
              onClick={() => { setTarget({ locationKey: item.locationKey }); setInternalLocate(value => value + 1) }}>{item.location || [item.episodeIndex && `第 ${item.episodeIndex} 集`, item.sceneIndex && `第 ${item.sceneIndex} 场`].filter(Boolean).join(" · ") || "已保存原文"}</button></h4>
            <p className="whitespace-pre-wrap break-words text-base leading-8">{item.text}</p>
          </article>)}
          {!group.count && <p className="text-sm text-muted-foreground">这一类尚无已保存的逐字依据。</p>}
        </section>)}
        {!page.groups.length && <p className="text-sm text-muted-foreground">这一类尚无已保存的逐字依据。</p>}
        {page.nextCursor && <Button variant="outline" disabled={loading} onClick={() => void loadMore()}>{loading ? "正在继续读取…" : `继续读取（已显示 ${page.items.length} / ${page.total}）`}</Button>}
      </div>}
    </div>
  </section>
}

export function ProductionWorkspaceEvidenceSide({ projectId, workspace, placement = "right", paired = false, children }: {
  projectId: string; workspace: ProductionWorkbenchWorkspace; placement?: "left" | "right"; paired?: boolean
  children: (onRead: OpenProductionEvidence) => React.ReactNode
}) {
  const [request, setRequest] = React.useState<{ kind: ProductionEvidenceKind; target?: ProductionEvidenceTarget; sequence: number } | null>(null)
  const [host, setHost] = React.useState<HTMLElement | null>(null)
  const origin = React.useRef<HTMLDivElement>(null)
  const trigger = React.useRef<HTMLElement | null>(null)
  const open: OpenProductionEvidence = (kind, target) => {
    trigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setHost(origin.current?.closest<HTMLElement>("[data-evidence-workspace]") ?? document.body)
    setRequest(previous => ({ kind, target, sequence: (previous?.sequence ?? 0) + 1 }))
  }
  const close = () => { setRequest(null); requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true })) }
  return <div ref={origin} className="min-w-0 self-start" data-evidence-side={workspace.key}>
    <div inert={request !== null} aria-hidden={request !== null ? true : undefined}>{children(open)}</div>
    {request && host && createPortal(<WorkspaceEvidencePane projectId={projectId} workspace={workspace}
      initialKind={request.kind} initialTarget={request.target} locateRequest={request.sequence}
      placement={placement} paired={paired} onClose={close} />, host)}
  </div>
}
