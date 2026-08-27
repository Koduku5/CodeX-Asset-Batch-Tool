import * as React from "react"
import "@/features/workbench/workbench-generation-batch-workspace.css"

import { Button } from "@/components/ui/button"
import type { GenerationWorkspaceProps } from "@/features/generation/generation-contracts"
import { GenerationWorkspace } from "@/features/generation/generation-workspace"
import { createGenerationPromptSource } from "@/features/prompt-studio/generation-prompt-source"
import { usePromptPresetSnapshot } from "@/features/prompt-studio/presets/use-prompt-preset-state"
import { cn } from "@/lib/utils"

export function WorkbenchGenerationBatchWorkspace(props: Omit<GenerationWorkspaceProps, "promptSource"> & { runtimeControls?: React.ReactNode }) {
  const {
    persistenceStatus,
    retryPersistence,
    activePreset,
  } = usePromptPresetSnapshot(props.active)
  const promptSource = React.useMemo(() => createGenerationPromptSource(activePreset), [activePreset])
  const presetReady = persistenceStatus.kind === "saved"

  return (
      <div className="flex h-full min-h-0 flex-col">
        {persistenceStatus.kind !== "saved" && (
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
            {persistenceStatus.kind === "error" && (
              <div className="flex shrink-0 items-center gap-2">
                <Button variant="outline" size="sm" onClick={retryPersistence}>重试</Button>
              </div>
            )}
          </div>
        )}
        <div
          className={cn("min-h-0 flex-1", !presetReady && "pointer-events-none opacity-50")}
          aria-busy={!presetReady}
          inert={!presetReady}
        >
          <GenerationWorkspace {...props} promptSource={promptSource} />
        </div>
      </div>
  )
}
