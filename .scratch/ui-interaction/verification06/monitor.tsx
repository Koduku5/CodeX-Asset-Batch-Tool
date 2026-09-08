import * as React from 'react'
import { createRoot } from 'react-dom/client'
import { ProductionWorkbench } from '../../../src/ui/features/workbench/production-workbench'
import { ScreenplayPipelinePanel, type ScreenplayPipelineHandle, type ScreenplayPipelineTaskControl } from '../../../src/ui/features/workbench/screenplay-pipeline-panel'
import '../../../src/ui/styles/globals.css'
const stages = ['split', 'analysis', 'world-overview', 'asset-visual-specs', 'excel'].map((id) => ({ id, state: 'complete' }))
const notify = () => {}
const refreshProject = async () => {}
function Harness() {
  const [open, setOpen] = React.useState(false)
  const [control, setControl] = React.useState<ScreenplayPipelineTaskControl | null>(null)
  const pipeline = React.useRef<ScreenplayPipelineHandle>(null)
  const trigger = React.useRef<HTMLButtonElement>(null)
  return <main className="dark min-h-screen bg-background p-6 text-foreground">
    <h1>已锁定资料的监听状态</h1>
    <ScreenplayPipelinePanel ref={pipeline} projectId="normal" screenplayAvailable stages={stages} notify={notify} onProjectRefresh={refreshProject} onOpenProductionWorkbench={() => setOpen(true)} onTaskControlChange={setControl} />
    <button onClick={() => void pipeline.current?.startOrContinue()}>执行监听继续</button>
    <button ref={trigger} onClick={() => setOpen(true)}>出图队列检查编辑</button>
    <output aria-label="监听任务控制">{JSON.stringify(control)}</output>
    <ProductionWorkbench projectId="normal" projectName="真实发布状态" open={open} onOpenChange={setOpen} returnFocusRef={trigger} onPublished={() => void pipeline.current?.refreshStatus()} />
  </main>
}
createRoot(document.getElementById('root')!).render(<Harness />)
