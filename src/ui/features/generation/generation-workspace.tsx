import type { ReactNode } from "react"

import { Button } from "@/components/ui/button"
import { ApiGenerationWorkspace } from "@/features/generation/backends/api-generation-workspace"
import { BuiltinGenerationWorkspace } from "@/features/generation/configuration/builtin-generation-workspace"
import { GenerationToolbar } from "@/features/generation/controls/generation-toolbar"
import type { GenerationWorkspaceProps } from "@/features/generation/generation-contracts"
import { useGenerationStudio } from "@/features/generation/use-generation-studio"

export function GenerationWorkspace({ active, activeTask, notify, projectId, promptSource, runTask, runtimeControls }: GenerationWorkspaceProps & { runtimeControls?: ReactNode }) {
  const studio = useGenerationStudio({ active, activeTask, notify, projectId, promptSource, runTask })
  const { actions, api, commandState, configuration, runStatus } = studio
  const { state } = configuration

  const configurationControls = <GenerationToolbar
        backend={state.backend}
        builtinConcurrency={state.builtinConcurrency}
        commandState={commandState}
        generationLimit={state.generationLimit}
        onBackendChange={api.changeBackend}
        onBuiltinConcurrencyChange={(value) => configuration.edit({ builtinConcurrency: value })}
        onGenerationLimitChange={(value) => configuration.edit({ generationLimit: value })}
        onPauseTask={() => void actions.pauseTask()}
        onStyleChange={configuration.changeStyle}
        runStatus={runStatus}
        runtimeControls={runtimeControls}
        style={state.style}
      />

  return <div className="generation-workspace-shell">
      {api.configurationError && <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-destructive">
        <span>{api.configurationError}</span><Button variant="outline" size="sm" onClick={() => void api.reloadConfiguration()}>重试读取出图配置</Button>
      </div>}
      {!api.configurationReady && !api.configurationError && <p role="status" className="text-xs text-muted-foreground">正在读取出图配置…</p>}
      {studio.runStatusError && <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-destructive/35 bg-destructive/5 px-4 py-3 text-sm">
        <span>任务状态暂时无法读取：{studio.runStatusError}</span>
        <Button variant="outline" size="sm" onClick={() => void studio.refreshRunStatus()}>重试读取</Button>
      </div>}
      <div className="min-h-0 flex-1">
        {state.backend === "builtin"
          ? <BuiltinGenerationWorkspace configurationControls={configurationControls} projectId={projectId} studio={studio} />
          : <div className="generation-dock-layout"><aside>{configurationControls}</aside><div className="min-w-0 space-y-4"><ApiGenerationWorkspace projectId={projectId} studio={api} /></div></div>}
      </div>
  </div>
}
