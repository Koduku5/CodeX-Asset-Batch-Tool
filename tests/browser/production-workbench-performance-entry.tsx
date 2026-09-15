import * as React from 'react';
import { createRoot } from 'react-dom/client';
import { ThemeProvider } from '../../src/ui/components/theme-provider';
import { ProductionWorkbench } from '../../src/ui/features/workbench/production-workbench';
import '../../src/ui/styles/globals.css';

const query = new URLSearchParams(location.search);
const projectId = query.get('projectId');
const manual = query.get('manual') === '1';
const root = document.getElementById('root');
if (!root || !projectId) throw new Error('performance workbench mount is incomplete');

function PerformanceEntry() {
  const [open, setOpen] = React.useState(!manual);
  React.useLayoutEffect(() => {
    const timing = window as typeof window & { __queueClickAt?: number; __queueShellMs?: number };
    if (open && timing.__queueClickAt !== undefined) timing.__queueShellMs = performance.now() - timing.__queueClickAt;
  }, [open]);
  return <ThemeProvider defaultTheme="dark" storageKey="ka-performance-theme">
    {manual && <button type="button" onClick={() => {
      const timing = window as typeof window & { __queueClickAt?: number; __queueShellMs?: number };
      timing.__queueClickAt = performance.now(); delete timing.__queueShellMs; setOpen(true);
    }}>打开出图队列</button>}
    <ProductionWorkbench projectId={projectId} projectName="477 项确定性性能夹具" open={open} onOpenChange={setOpen} />
  </ThemeProvider>;
}

createRoot(root).render(<PerformanceEntry />);
