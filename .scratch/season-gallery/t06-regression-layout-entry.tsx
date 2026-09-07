import React from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'motion/react';
import { WorkbenchCommandSidebar } from '../../src/ui/features/workbench/workbench-command-sidebar';
import '../../src/ui/styles/globals.css';

const noop = () => {};
const projects = Array.from({ length: 40 }, (_, i) => ({ projectId: `p-${i}`, displayName: `测试项目 ${i + 1}`, availability: 'available', storageMode: 'current', statusSummary: { state: 'idle' } }));
function App() {
  const [selected, select] = React.useState('p-0');
  const destinationButtonRefs = React.useRef(new Map());
  const fileInputRef = React.useRef<HTMLInputElement>(null);
  return <LazyMotion features={domAnimation}><div className="command-root" style={{ display: 'flex' }}>
    <WorkbenchCommandSidebar activeProjectId={selected} deleteDisabled={false} deleteLabel="删除当前项目" destination="monitor"
      destinationButtonRefs={destinationButtonRefs} fileInputRef={fileInputRef} onCreate={noop} onDelete={noop}
      onImportScreenplay={noop} onDirectory={noop} onRename={noop} projects={projects} projectsLoading={false}
      renameDisabled={false} navigate={select} multi={{ groups: [], selectedGroupId: null, activeGroup: null, loading: false,
        error: '', busy: false, selectGroup: noop, convert: noop, add: noop, renumber: noop }} />
    <main className="command-main"><div style={{ height: 1600 }}>滚动内容</div><button id="last-action">最后一项操作</button></main>
    <div id="dock-obstacle" style={{ position: 'absolute', height: 42, bottom: 16, left: 300, right: 16, background: '#444' }}>出图操作条占用区域</div>
  </div></LazyMotion>;
}
createRoot(document.getElementById('root')!).render(<App />);
