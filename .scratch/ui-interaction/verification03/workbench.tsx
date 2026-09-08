// Authored layout fixture only; never touches a project or a production task.
import * as React from 'react'
import { createRoot } from 'react-dom/client'
import { ProductionWorkbench } from '../../../src/ui/features/workbench/production-workbench'
import '../../../src/ui/styles/globals.css'
function Harness() {
  const [open, setOpen] = React.useState(false)
  const trigger = React.useRef<HTMLButtonElement>(null)
  return <main className="dark min-h-screen bg-background p-6 text-foreground"><p>布局验收样例 · 合同字段由独立样本提供</p>
    <button ref={trigger} className="mt-4 rounded border p-3" onClick={() => setOpen(true)}>出图队列检查编辑</button>
    <ProductionWorkbench projectId="layout" projectName="长名称系列 · 第 2 季" open={open} onOpenChange={setOpen} returnFocusRef={trigger} />
  </main>
}
createRoot(document.getElementById('root')!).render(<Harness />)
