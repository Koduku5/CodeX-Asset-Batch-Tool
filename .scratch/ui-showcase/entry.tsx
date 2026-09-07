import React from 'react';
import { createRoot } from 'react-dom/client';
import { Button } from '../../src/ui/components/ui/button';
import { AssetImportanceProvider, AssetImportanceLauncher } from '../../src/ui/features/asset-importance/asset-importance-panel';
import { AssetIdentityLauncher } from '../../src/ui/features/asset-identity/asset-identity-panel';
import { GalleryDialog } from '../../src/ui/features/gallery/gallery-dialog';
import { GalleryRevisionDialog } from '../../src/ui/features/gallery/gallery-revision-dialog';
import { GalleryAdapter } from '../../src/ui/services/gallery-adapter.mjs';
import { useGalleryRevisionBatches } from '../../src/ui/features/gallery/use-gallery-revision-batches';
import { ReviewDemo } from './review';
import { samples } from './fixtures.mjs';
import '../../src/ui/styles/globals.css';

const adapter = new GalleryAdapter();
function Gallery({ notify }: { notify: (text: string) => void }) {
  const revisions = useGalleryRevisionBatches({ adapter, notify, open: true, projectId: 'p' });
  return <GalleryDialog presentation="workspace" open onOpenChange={() => {}} adapter={adapter}
    projectId="p" projectName="林舟 · 交互演示" revisions={revisions} notify={notify} />;
}
function App() {
  const [view, setView] = React.useState('overview');
  const [notice, setNotice] = React.useState('');
  const [epoch, setEpoch] = React.useState(0);
  const [repair, setRepair] = React.useState(false);
  const [assets, setAssets] = React.useState<any[]>([]);
  const [advancing, setAdvancing] = React.useState(false);
  const notify = React.useCallback((text: string) => setNotice(text), []);
  const openRepair = async () => {
    try { const data = await adapter.getState({ projectId: 'p' }); setAssets(data.assets); setRepair(true); }
    catch (error) { setNotice((error as Error).message); }
  };
  const advance = async () => {
    setAdvancing(true);
    try { const res = await fetch('/demo/advance', { method: 'POST' }); const data = await res.json();
      if (!res.ok) throw new Error(data.error?.message); setNotice(data.message); setEpoch((n) => n + 1); }
    catch (error) { setNotice((error as Error).message); }
    finally { setAdvancing(false); }
  };
  return <AssetImportanceProvider projectId="p" busy={false}>
    <div className="min-h-screen bg-background text-foreground">
      <header className="sticky top-0 z-20 border-b bg-background/95 px-6 py-4 backdrop-blur">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div><h1 className="text-xl font-semibold">把交互摊开看</h1>
            <p className="mt-1 text-sm text-muted-foreground">正式组件 · 充实样例 · 隔离演示数据。返修结果与评估状态仅用于点评，不调用真实生成。</p></div>
          <a className="text-sm underline underline-offset-4" href="http://127.0.0.1:4173/">返回原工作台</a>
        </div>
        <nav aria-label="交互展示入口" className="mt-4 flex flex-wrap gap-2">
          <Button variant={view === 'overview' ? 'default' : 'outline'} onClick={() => setView('overview')}>样例总览</Button>
          <AssetImportanceLauncher />
          <AssetIdentityLauncher projectId="p" />
          <Button variant={view === 'review' ? 'default' : 'outline'} onClick={() => setView('review')}>人工审核与归并</Button>
          <Button variant="outline" onClick={() => void openRepair()}>人工返修</Button>
          <Button variant={view === 'gallery' ? 'default' : 'outline'} onClick={() => setView('gallery')}>图库、历史与衍生</Button>
        </nav>
        {notice && <p role="status" className="mt-3 rounded-md bg-muted px-3 py-2 text-sm">{notice}</p>}
      </header>
      <main className="mx-auto max-w-[1600px] p-6">
        {view === 'overview' && <div className="space-y-6">
          <section className="grid gap-4 md:grid-cols-3">
            <article className="rounded-xl border p-5"><h2 className="font-semibold">重要性与关注点</h2><p className="mt-2 text-sm text-muted-foreground">6 项资产覆盖核心、重要、一般、次要、待复核与失败。点上方入口可筛选、看原文依据、重试失败项。</p></article>
            <article className="rounded-xl border p-5"><h2 className="font-semibold">主体、造型与归并</h2><p className="mt-2 text-sm text-muted-foreground">同一人的常服与礼服、已确认及待确认基础形态、身份疑点。可以修改基础形态，或进入审核尝试改名、合并、拆分、撤销。</p></article>
            <article className="rounded-xl border p-5"><h2 className="font-semibold">人工返修与图片历史</h2><p className="mt-2 text-sm text-muted-foreground">两张可见图片、已完成及待处理返修、独立版本。可以填写返修意见、选择重绘参考，或从详情继续衍生。</p></article>
          </section>
          <div className="grid gap-6 lg:grid-cols-[340px_1fr]">
            <section className="grid grid-cols-2 gap-3 self-start">
              {['black-coat', 'white-suit'].map((name, i) => <figure key={name} className="overflow-hidden rounded-xl border">
                <img className="aspect-[2/3] w-full object-cover" src={new URL(`./images/${name}.png`, import.meta.url).href} alt={i ? '林舟白色礼服样例' : '林舟常服样例'} />
                <figcaption className="p-3 text-sm font-medium">林舟 · {i ? '白色礼服' : '常服'}</figcaption>
              </figure>)}
            </section>
            <section className="grid gap-3 sm:grid-cols-2" aria-label="资产内容预览">
              {samples.map((row) => <article key={row[0]} className="rounded-xl border p-4">
                <h2 className="font-semibold">{row[1]}</h2><p className="mt-1 text-xs text-muted-foreground">{row[0]}</p>
                <p className="mt-3 text-sm">{row[5]}</p><p className="mt-3 text-sm"><strong>制作关注点：</strong>{row[6]}</p>
              </article>)}
            </section>
          </div>
        </div>}
        {view === 'review' && <section className="rounded-xl border p-5"><ReviewDemo /></section>}
        {view === 'gallery' && <>
          <div className="mb-4 flex flex-wrap items-center gap-3 rounded-lg border border-dashed p-3">
            <Button variant="outline" disabled={advancing} onClick={() => void advance()}>{advancing ? '正在加入演示结果…' : '模拟完成一项返修'}</Button>
            <p className="text-sm text-muted-foreground">查看排队 → 完成 → 历史候选的变化；使用已有样例图，不执行模型任务。</p>
          </div>
          <div className="min-h-[750px]"><Gallery key={epoch} notify={notify} /></div>
        </>}
      </main>
      <GalleryRevisionDialog open={repair} onOpenChange={setRepair} projectId="p" assets={assets.slice(0, 1)}
        imageIds={assets.slice(0, 1).map((a) => a.currentImageId)} referenceAssets={assets}
        thumbnailUrl={(imageId) => adapter.thumbnailUrl({ projectId: 'p', imageId })}
        adapter={adapter} notify={notify} onCreated={() => { setRepair(false); setView('gallery'); setEpoch((n) => n + 1); }} />
    </div>
  </AssetImportanceProvider>;
}
const root = import.meta.hot?.data.root ?? createRoot(document.getElementById('root')!);
if (import.meta.hot) import.meta.hot.data.root = root;
root.render(<App />);
