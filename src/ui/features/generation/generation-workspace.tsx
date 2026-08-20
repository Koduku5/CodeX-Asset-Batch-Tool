import { Button } from "@/components/ui/button"
import { ScrollArea } from "@/components/ui/scroll-area"
import { ApiGenerationWorkspace } from "@/features/generation/backends/api-generation-workspace"
import { BuiltinGenerationWorkspace } from "@/features/generation/configuration/builtin-generation-workspace"
import { GenerationToolbar } from "@/features/generation/controls/generation-toolbar"
import type { GenerationWorkspaceProps } from "@/features/generation/generation-contracts"
import { useGenerationStudio } from "@/features/generation/use-generation-studio"

export function GenerationWorkspace({ active, activeTask, notify, projectId, promptSource, runTask }: GenerationWorkspaceProps) {
  const studio = useGenerationStudio({ active, activeTask, notify, projectId, promptSource, runTask })
  const { actions, api, commandState, configuration, runStatus } = studio
  const { state } = configuration

  return <ScrollArea className="h-full">
    <div className="space-y-5 p-5">
      <GenerationToolbar
        backend={state.backend}
        builtinConcurrency={state.builtinConcurrency}
        commandState={commandState}
        generationLimit={state.generationLimit}
        onBackendChange={configuration.setBackend}
        onBuiltinConcurrencyChange={(value) => configuration.edit({ builtinConcurrency: value })}
        onGenerationLimitChange={(value) => configuration.edit({ generationLimit: value })}
        onPauseTask={() => void actions.pauseTask()}
        onStyleChange={configuration.changeStyle}
        runStatus={runStatus}
        style={state.style}
      />
      {studio.runStatusError && <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-destructive/35 bg-destructive/5 px-4 py-3 text-sm">
        <span>任务状态暂时无法读取：{studio.runStatusError}</span>
        <Button variant="outline" size="sm" onClick={() => void studio.refreshRunStatus()}>重试读取</Button>
      </div>}
      {state.backend === "builtin"
        ? <BuiltinGenerationWorkspace activeTask={activeTask} projectId={projectId} studio={studio} />
        : <ApiGenerationWorkspace projectId={projectId} studio={api} />}
    </div>
  </ScrollArea>
}
