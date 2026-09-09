import { Button } from "@/components/ui/button"
import type { PromptPresetPersistenceStatus } from "@/features/prompt-studio/presets/use-prompt-preset-state"
import { cn } from "@/lib/utils"

export function PresetPersistenceBanner({ persistenceStatus, retryPersistence, recoverPersistenceWithCurrentState }: {
  persistenceStatus: PromptPresetPersistenceStatus
  retryPersistence: () => void
  recoverPersistenceWithCurrentState: () => void
}) {
  if (persistenceStatus.kind === "saved") return null
  return (
    <div
      role={persistenceStatus.kind === "error" || persistenceStatus.kind === "recovery-error" ? "alert" : "status"}
      aria-live="polite"
      className={cn(
        "flex shrink-0 items-center justify-between gap-3 border-b px-5 py-2 text-xs",
        persistenceStatus.kind === "error" || persistenceStatus.kind === "recovery-error"
          ? "border-destructive/30 bg-destructive/5 text-destructive"
          : "bg-muted/40 text-muted-foreground",
      )}
    >
      <span className="min-w-0 flex-1">{persistenceStatus.message}</span>
      {(persistenceStatus.kind === "error" || persistenceStatus.kind === "recovery-error") && (
        <div className="flex shrink-0 items-center gap-2">
          <Button variant="outline" size="sm" onClick={retryPersistence}>重试</Button>
          {persistenceStatus.kind === "recovery-error" && (
            <Button size="sm" onClick={recoverPersistenceWithCurrentState}>用当前状态恢复</Button>
          )}
        </div>
      )}
    </div>
  )
}
