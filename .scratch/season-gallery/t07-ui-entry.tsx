import React from 'react';
import { createRoot } from 'react-dom/client';
import { GalleryDialog } from '../../src/ui/features/gallery/gallery-dialog';
import { GalleryAdapter } from '../../src/ui/services/gallery-adapter.mjs';
import { useGalleryRevisionBatches } from '../../src/ui/features/gallery/use-gallery-revision-batches';
import '../../src/ui/styles/globals.css';
const adapter = new GalleryAdapter();
const notify = console.log;
function App() {
 const revisions = useGalleryRevisionBatches({ adapter, notify, open: true, projectId: 'p' });
 return <div style={{ height: '100vh' }}><GalleryDialog presentation="workspace" open onOpenChange={() => {}}
 adapter={adapter} projectId="p" projectName="新造型衍生验收" revisions={revisions} notify={notify} /></div>;
}
createRoot(document.getElementById('root')!).render(<App />);
