import * as React from 'react'
import { createRoot } from 'react-dom/client'
import '@/styles/globals.css'
import { GalleryExportButton } from '@/features/gallery/gallery-export-button'
function App(){
 const [message,setMessage]=React.useState('')
 return <main className="studio-control-theme min-h-screen bg-background p-5 text-foreground">
 <h1 className="mb-4 text-xl font-semibold">图库交付 · 普通浏览器能力验收</h1>
 <p className="mb-5 text-sm text-muted-foreground">此页面没有桌面桥。正式导出按钮应明确不可用，不模拟原生目录选择。</p>
 <div className="flex flex-wrap justify-end gap-2"><GalleryExportButton projectId="p" notify={setMessage}/></div>
 <p role="status">{message}</p></main>
}
createRoot(document.getElementById('root')!).render(<App/>);
