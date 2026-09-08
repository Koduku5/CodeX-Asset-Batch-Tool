import React from 'react';
import { createRoot } from 'react-dom/client';
import { GalleryDialog } from '../../../src/ui/features/gallery/gallery-dialog';
import { GalleryAdapter } from '../../../src/ui/services/gallery-adapter.mjs';
import { useGalleryRevisionBatches } from '../../../src/ui/features/gallery/use-gallery-revision-batches';
import '../../../src/ui/styles/globals.css';
const adapter = new GalleryAdapter();
function App() {
  const [notice, setNotice] = React.useState('隔离样例 · 未启用模型执行器');
  const notify = React.useCallback((text: string) => setNotice(text), []);
  const revisions = useGalleryRevisionBatches({ adapter, notify, open: true, projectId: 'p' });
  return <div className="dark flex h-screen flex-col bg-background text-foreground">
    <div className="flex flex-wrap items-center gap-3 border-b p-3 text-sm"><p role="status">{notice}</p><button className="rounded border px-3 py-1" onClick={async () => {
      try {
        const response = await fetch('/demo/advance', { method: 'POST' });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error?.message ?? '模拟完成失败');
        await revisions.refresh(); setNotice(result.completed ? '演示结果已写入真实图库历史，请刷新结果' : '没有等待完成的返修');
      } catch (error) { setNotice((error as Error).message); }
    }}>模拟完成返修</button></div>
    <div className="min-h-0 flex-1"><GalleryDialog presentation="workspace" open onOpenChange={() => {}} adapter={adapter} projectId="p" projectName="返修审核验收" revisions={revisions} notify={notify} /></div>
  </div>;
}
createRoot(document.getElementById('root')!).render(<App />);
