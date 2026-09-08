import * as React from 'react'
import { createRoot } from 'react-dom/client'
import { ProductionWorkbench } from '../../../src/ui/features/workbench/production-workbench'
import '../../../src/ui/styles/globals.css'
function Harness() {
  const [open, setOpen] = React.useState(false)
  const [published, setPublished] = React.useState(0)
  const trigger = React.useRef<HTMLButtonElement>(null)
  const projectId = new URLSearchParams(location.search).get('projectId') || 'fixture'
  return <main className="dark min-h-screen bg-background p-6 text-foreground"><p>锁定导表 · 模拟 DTO 隔离验收</p>
    <button ref={trigger} className="mt-4 rounded border p-3" onClick={() => setOpen(true)}>出图队列检查编辑</button>
    <output aria-label="项目刷新次数">{published}</output>
    <ProductionWorkbench projectId={projectId} projectName="核对项目" open={open} onOpenChange={setOpen} returnFocusRef={trigger} onPublished={() => setPublished((v) => v + 1)} />
  </main>
}
createRoot(document.getElementById('root')!).render(<Harness />)
