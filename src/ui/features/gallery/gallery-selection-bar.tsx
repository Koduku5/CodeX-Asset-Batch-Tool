import { Sparkles } from "lucide-react"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"

export function GallerySelectionBar({ count, derivationOpen, onRevise, onApplyPreset, onClear }: {
  count: number
  derivationOpen: boolean
  onRevise: () => void
  onApplyPreset: () => void
  onClear: () => void
}) {
  if (!count) return null
  return <footer aria-label="已选图片批量操作" className={cn("flex flex-wrap items-center justify-between gap-2 border-t bg-background px-4 py-2 text-foreground transition-[margin] sm:px-5", derivationOpen && "md:mr-[28rem]")}>
    <strong className="text-xs" aria-live="polite">已选择 {count} 张</strong>
    <div className="flex flex-wrap items-center gap-2">
      <Button variant="outline" size="sm" onClick={onRevise}><Sparkles />返修所选</Button>
      <Button variant="outline" size="sm" onClick={onApplyPreset}><Sparkles />应用预设</Button>
      <Button variant="ghost" size="sm" onClick={onClear}>取消选择</Button>
    </div>
  </footer>
}
