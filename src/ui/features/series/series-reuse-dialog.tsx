import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog'
import { SeriesProductionPanel } from './series-production-panel'

export function SeriesReuseDialog({ projectId, busy, onChanged }: {
  projectId: string; busy: boolean; onChanged: () => Promise<void>
}) {
  return <Dialog><DialogTrigger asChild><Button variant="outline" size="sm">跨季复用</Button></DialogTrigger>
    <DialogContent><DialogHeader><DialogTitle>本季已确认资产与图片</DialogTitle>
      <DialogDescription>查看自动复用、待换装和缺图状态，修改默认形态与跨季归属。</DialogDescription>
    </DialogHeader><SeriesProductionPanel key={projectId} projectId={projectId} disabled={busy} onChanged={onChanged} /></DialogContent>
  </Dialog>
}
