import { AlertTriangle, ArrowRight, Pencil } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import type { ProductionWorkbenchIndexData } from "./production-workbench-types"

const conflictLabels: Record<string, string> = { identity: "身份", visual_form: "造型", name: "名称", category: "类别", production_qualification: "制作资格" }

export function ProductionIndexReviewPanel({ review, canEdit, onOpenSides, onEdit }: {
  review: ProductionWorkbenchIndexData["review"]; canEdit: boolean
  onOpenSides: (keys: string[]) => void; onEdit: () => void
}) {
  return <section className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6" aria-labelledby="review-index-title">
    <div className="mx-auto max-w-4xl space-y-4">
      <div><h2 id="review-index-title" className="text-base font-semibold">待核对疑点</h2>
        <p className="mt-1 text-sm text-muted-foreground">索引只列出疑点原因和明确关联的工作台对象；打开后分别读取双方资料，不按名称猜测。</p></div>
      {review.cases.map(item => <article key={item.caseId} className="rounded-xl border bg-card/35 p-4">
        <div className="flex flex-wrap items-start gap-2"><AlertTriangle className="mt-0.5 size-4 text-warning" aria-hidden="true" />
          <div className="min-w-0 flex-1"><p className="break-words text-sm font-medium">{item.reason || "该项需要人工确认"}</p>
            <div className="mt-2 flex flex-wrap gap-1">{item.conflictTypes.map(type => <Badge key={type} variant="warning">{conflictLabels[type] ?? type}</Badge>)}
              <Badge variant="muted">{item.sideKeys.length} 个明确对象</Badge></div></div>
          <Button variant="outline" size="sm" disabled={!item.sideKeys.length} onClick={() => onOpenSides(item.sideKeys)}>
            查看双方资料<ArrowRight /></Button>
        </div>
      </article>)}
      {!review.cases.length && <p className="rounded-xl border p-8 text-center text-sm text-muted-foreground">当前没有待核对疑点。</p>}
      {canEdit && <div className="flex justify-end"><Button variant="outline" onClick={onEdit}><Pencil />在完整队列修正</Button></div>}
    </div>
  </section>
}
