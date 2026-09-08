import * as React from 'react'
import { createRoot } from 'react-dom/client'
import '@/styles/globals.css'
import { WorkbenchPipelineOverview } from '@/features/workbench/workbench-pipeline-overview'
import { ProductionWorkbench } from '@/features/workbench/production-workbench'
import { useProductionPipelineStatus } from '@/features/workbench/use-production-pipeline-status'
import { productionPipelineStages, stageOpensProductionWorkbench } from '@/features/workbench/production-pipeline-presentation.mjs'
import { PIPELINE_STAGE_DESCRIPTORS } from '../../src/shared/pipeline-stage-descriptors.mjs'

const { projectId } = await fetch('/fixture/info').then(r => r.json())
const timing = { getSnapshot: () => 0, isDynamic: () => false, subscribe: () => () => {},
  materialize: () => ({ activeStageElapsedSeconds: null, projectElapsedSeconds: 0, stageElapsedSeconds: {} }) }
const initial = PIPELINE_STAGE_DESCRIPTORS.map(s => ({ ...s, state: s.externalRegistrationState ?? 'waiting' }))
function Preview() {
  const [open, setOpen] = React.useState(false)
  const [dock, setDock] = React.useState(false)
  const [running, setRunning] = React.useState(false)
  const trigger = React.useRef<HTMLButtonElement>(null)
  const status = useProductionPipelineStatus(projectId, open)
  const stages = productionPipelineStages(initial, status.data, status)
  const locked = status.data?.production?.lock?.state === 'published'
  return <div className="command-root studio-control-theme dark" style={{ padding: 24, minHeight: '100vh' }}>
    <main className="mx-auto max-w-6xl space-y-5">
      <h1 className="text-2xl font-semibold">制作流程与核验入口</h1>
      <p className="text-sm text-muted-foreground">隔离验收项目 · 使用正式卡片和检查编辑组件，保存与锁定调用真实本地服务。</p>
      <div className="flex flex-wrap gap-4"><button ref={trigger} className="rounded-lg border px-3 py-2" onClick={() => setOpen(true)}>出图队列检查编辑</button>
        <label><input type="checkbox" checked={running} onChange={e => setRunning(e.target.checked)} /> 模拟当前批次运行中</label></div>
      <WorkbenchPipelineOverview studio={{ activeProjectAvailable: true, activeProjectId: projectId,
        projectBusy: running, pauseTaskAllowed: running, pipelineActuallyRunning: running,
        activePipelineStageId: running ? 'generation' : null, busyAction: null, currentStageLabel: '核验',
        displayPipelineStages: stages, pendingAssetsReady: false, screenplaySource: '外部资产表',
        showSummaryProgressPercent: false, showVisualSpecsCard: false, stageTimingDisplay: timing,
        startTaskAction: null, startTaskAllowed: false, startTaskIntent: 'none', summaryProgress: 0, visualSpecsTask: null,
        pause: () => setRunning(false), start: () => {},
        idleEntry: { label: locked ? '配置出图' : '出图队列检查编辑', activate: () => locked ? setDock(true) : setOpen(true) },
        activateStage: s => stageOpensProductionWorkbench(s) ? setOpen(true) : s.id === 'generation' ? setDock(true) : undefined }} />
      {dock && <p role="status">已触发配置出图入口；本验收页不启动真实出图。</p>}
      <ProductionWorkbench projectId={projectId} projectName="外部资产表核验样例" open={open} onOpenChange={setOpen} returnFocusRef={trigger} />
    </main>
  </div>
}
createRoot(document.getElementById('root')!).render(<Preview />)
