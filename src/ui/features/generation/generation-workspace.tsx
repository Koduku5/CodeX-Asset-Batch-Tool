import * as React from "react"
import type { ReactNode } from "react"
import { FileSpreadsheet } from "lucide-react"

import { Button } from "@/components/ui/button"
import { ApiGenerationWorkspace } from "@/features/generation/backends/api-generation-workspace"
import { BuiltinGenerationWorkspace } from "@/features/generation/configuration/builtin-generation-workspace"
import { GenerationToolbar } from "@/features/generation/controls/generation-toolbar"
import type { GenerationWorkspaceProps } from "@/features/generation/generation-contracts"
import { useGenerationStudio } from "@/features/generation/use-generation-studio"
import { generationProjectAdapter } from "@/features/generation/generation-adapters"
import { safeMessage } from "@/lib/error-message"

export function GenerationWorkspace({ active, activeTask, notify, projectId, promptSource, runTask, runtimeControls }: GenerationWorkspaceProps & { runtimeControls?: ReactNode }) {
  const studio = useGenerationStudio({ active, activeTask, notify, projectId, promptSource, runTask })
  const assetTableInputRef = React.useRef<HTMLInputElement>(null)
  const [assetTableBusy, setAssetTableBusy] = React.useState(false)
  const [assetTableStatus, setAssetTableStatus] = React.useState<string | null>(null)
  const { actions, api, commandState, configuration, runStatus } = studio
  const { state } = configuration

  const buildQueueFromAssetTable = async (file: File | undefined) => {
    if (!file || !projectId || assetTableBusy) return
    setAssetTableBusy(true)
    setAssetTableStatus(null)
    try {
      const result = await generationProjectAdapter.buildQueueFromAssetTable({ projectId, file })
      setAssetTableStatus(`已根据资产表建立 ${result.queue.assetCount} 项批量队列`)
      await studio.refreshRunStatus()
    } catch (error) {
      const message = safeMessage(error, "根据资产表建立批量队列失败")
      setAssetTableStatus(message)
      notify(message, "error")
    } finally {
      setAssetTableBusy(false)
      if (assetTableInputRef.current) assetTableInputRef.current.value = ""
    }
  }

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
      <div className="flex flex-wrap items-center justify-end gap-2">
        <input
          ref={assetTableInputRef}
          type="file"
          accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          className="sr-only"
          aria-label="选择用于建立批量队列的资产表"
          onChange={(event) => void buildQueueFromAssetTable(event.currentTarget.files?.[0])}
        />
        <Button
          variant="outline"
          disabled={assetTableBusy || !projectId}
          onClick={() => assetTableInputRef.current?.click()}
        ><FileSpreadsheet />{assetTableBusy ? "正在根据资产表建立队列" : "根据资产表建立批量队列"}</Button>
        {assetTableStatus && <span className="text-xs text-muted-foreground" role="status">{assetTableStatus}</span>}
      </div>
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
