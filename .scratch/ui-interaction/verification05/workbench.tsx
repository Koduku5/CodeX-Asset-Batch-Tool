import * as React from 'react'
import { createRoot } from 'react-dom/client'
import { ProductionWorkbench } from '../../../src/ui/features/workbench/production-workbench'
import '../../../src/ui/styles/globals.css'
function Harness() {
  const [open, setOpen] = React.useState(false)
  const query = new URLSearchParams(location.search)
  const projectId = query.get('projectId') || (query.has('external') ? 'external' : 'screenplay')
  return <main className="dark min-h-screen bg-background p-6 text-foreground"><p>两阶段工作台 · 隔离验收，不操作实际项目</p>
    <button className="mt-4 rounded border p-3" onClick={() => setOpen(true)}>出图队列检查编辑</button>
    <ProductionWorkbench projectId={projectId} projectName={projectId === 'external' ? '外部资产表项目' : '剧本项目'} open={open} onOpenChange={setOpen} />
  </main>
}
createRoot(document.getElementById('root')!).render(<Harness />)
