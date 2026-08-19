import { Badge } from "@/components/ui/badge"
import {
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"

export function PendingDialogHeader({ ready, pendingCount }: {
  ready: boolean
  pendingCount: number
}) {
  return (
    <DialogHeader className="border-b px-5 py-4 sm:px-6">
      <div className="flex flex-wrap items-center gap-2">
        <DialogTitle>人工确认待定资产</DialogTitle>
        <Badge variant={ready ? "warning" : "muted"}>{pendingCount} 项待确认</Badge>
      </div>
      <DialogDescription>
        单集分析已经保留候选事实和首次出现顺序。全部确认完成后，固定脚本才会正式纳入并统一整理资产 ID。
      </DialogDescription>
    </DialogHeader>
  )
}
