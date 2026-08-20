import { ScrollArea } from "@/components/ui/scroll-area"
import { ApiGenerationWorkspace } from "@/features/generation/backends/api-generation-workspace"
import { BuiltinGenerationWorkspace } from "@/features/generation/configuration/builtin-generation-workspace"
import { GenerationToolbar } from "@/features/generation/controls/generation-toolbar"
import type { GenerationWorkspaceProps } from "@/features/generation/generation-contracts"
import { useGenerationStudio } from "@/features/generation/use-generation-studio"

export function GenerationWorkspace({ active, activeTask, notify, projectId, promptSource, runTask }: GenerationWorkspaceProps) {
  const studio = useGenerationStudio({ active, activeTask, notify, projectId, promptSource, runTask })
  const { actions, api, commandState, configuration, handoff } = studio
  const { state } = configuration

  return <ScrollArea className="h-full">
    <div className="space-y-5 p-5">
      <GenerationToolbar
        backend={state.backend}
        builtinConcurrency={state.builtinConcurrency}
        commandState={commandState}
        generationLimit={state.generationLimit}
        handoff={handoff}
        onBackendChange={configuration.setBackend}
        onBuiltinConcurrencyChange={(value) => configuration.edit({ builtinConcurrency: value })}
        onCancelImagegen={() => void actions.cancelImagegen()}
        onGenerationLimitChange={(value) => configuration.edit({ generationLimit: value })}
        onPauseImagegen={() => void actions.pauseImagegen()}
        onRetryImagegen={() => void actions.retryImagegenHandoff()}
        onStyleChange={configuration.changeStyle}
        style={state.style}
      />
      {state.backend === "builtin"
        ? <BuiltinGenerationWorkspace activeTask={activeTask} projectId={projectId} studio={studio} />
        : <ApiGenerationWorkspace projectId={projectId} studio={api} />}
    </div>
  </ScrollArea>
}
