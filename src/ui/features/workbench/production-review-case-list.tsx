import * as React from "react"
import { ListFilter, Search } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import type { ReviewCase } from "./production-workbench-types"

export function ProductionReviewCaseList({ cases, currentId, busy, onSelect }: {
  cases: ReviewCase[]; currentId: string; busy: boolean; onSelect: (id: string) => void
}) {
  const [query, setQuery] = React.useState("")
  const [open, setOpen] = React.useState(false)
  const normalized = query.trim().toLocaleLowerCase()
  const visible = cases.filter((item) => item.sides.some((side) =>
    `${side.assetName} ${side.observedName ?? ""}`.toLocaleLowerCase().includes(normalized)))
  const contents = <>
    <div className="space-y-3 border-b p-4">
      <p className="text-sm font-medium">待核对列表 <span className="ml-1 text-xs tabular-nums text-muted-foreground">{cases.length}</span></p>
      <div className="relative"><Search className="pointer-events-none absolute left-3 top-3 size-4 text-muted-foreground" /><Input className="pl-9" aria-label="搜索待核对对象" placeholder="搜索任一对象名称" value={query} onChange={(event) => setQuery(event.target.value)} /></div>
    </div>
    <nav className="identity-review-case-list min-h-0 flex-1 space-y-2 overflow-y-auto p-3" aria-label="待核对对象列表">
      {visible.map((item) => <Button key={item.caseId} variant="ghost" className="h-auto min-h-20 w-full flex-col items-start gap-1.5 px-3 py-3 text-left whitespace-normal" aria-current={currentId === item.caseId ? "true" : undefined} aria-label={item.sides.map((side) => side.assetName).join(" 与 ")} disabled={busy} onClick={() => { onSelect(item.caseId); setOpen(false) }}>
        <strong className="block break-words text-sm font-medium">{item.sides[0]?.assetName ?? "未命名条目"}</strong>
        <span className="block break-words text-xs font-normal leading-5 text-muted-foreground">{item.sides.length > 1 ? `与 ${item.sides.slice(1).map((side) => side.assetName).join("、")}` : "待补充对照对象"}</span>
      </Button>)}
      {!visible.length && <p role="status" className="px-2 py-5 text-sm leading-6 text-muted-foreground">没有匹配的对象，请换个名称搜索。</p>}
    </nav>
  </>
  return <>
    <aside className="studio-glass-panel hidden w-60 shrink-0 flex-col border-r bg-card/30 md:flex" aria-label="待核对列表">{contents}</aside>
    <div className="shrink-0 border-b px-4 py-3 md:hidden">
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogTrigger asChild><Button variant="outline" size="sm"><ListFilter className="size-4" />待核对列表 · {cases.length}</Button></DialogTrigger>
        <DialogContent className="studio-control-theme studio-workspace-theme dark left-0 top-0 flex h-dvh max-h-dvh w-[min(20rem,calc(100vw-2rem))] max-w-none translate-x-0 translate-y-0 flex-col gap-0 overflow-hidden rounded-none p-0 sm:p-0 data-[state=open]:animate-none data-[state=closed]:animate-none">
          <DialogTitle className="sr-only">选择待核对对象</DialogTitle><DialogDescription className="sr-only">搜索任一对象名称，选择需要处理的一组。</DialogDescription>
          {contents}
        </DialogContent>
      </Dialog>
    </div>
  </>
}
