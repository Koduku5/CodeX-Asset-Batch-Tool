import { AlertTriangle, ChevronRight } from "lucide-react"

export function PendingAssetBanner({ count, projectAvailable, open }: {
  count: number
  projectAvailable: boolean
  open: () => void
}) {
  if (count <= 0) return null
  return (
    <button type="button" onClick={open} disabled={!projectAvailable} className="group flex w-full flex-col gap-4 rounded-xl border border-warning/55 bg-warning/8 p-4 text-left transition-[border-color,background-color,box-shadow] hover:border-warning hover:bg-warning/12 hover:shadow-sm disabled:cursor-not-allowed disabled:opacity-50 sm:flex-row sm:items-center sm:justify-between" aria-label={`打开 ${count} 项待确认资产`}>
      <div className="flex min-w-0 gap-3">
        <AlertTriangle className="mt-0.5 size-5 shrink-0 text-warning" />
        <div className="min-w-0">
          <p className="text-sm font-semibold">有 {count} 项资产需要人工确认</p>
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
            其他集数和世界观总览可以继续完成；确认结束后才会统一整理资产 ID、生成资产设定和 Excel。
          </p>
        </div>
      </div>
      <ChevronRight className="size-5 shrink-0 text-warning transition-transform group-hover:translate-x-1" aria-hidden="true" />
    </button>
  )
}
