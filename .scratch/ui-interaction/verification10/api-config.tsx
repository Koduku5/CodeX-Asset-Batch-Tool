import * as React from 'react'
import { createRoot } from 'react-dom/client'
import '@/styles/globals.css'
import { useApiGeneration } from '@/features/generation/backends/use-api-generation'
import { ApiGenerationWorkspace } from '@/features/generation/backends/api-generation-workspace'
import { GalleryDerivationDrawer } from '@/features/gallery/gallery-derivation-drawer'
import { GalleryAdapter } from '@/services/gallery-adapter.mjs'
import { Button } from '@/components/ui/button'
import type { GalleryAsset } from '@/features/gallery/gallery-types'
const adapter=new GalleryAdapter()
function App(){
 const [backend,setBackend]=React.useState('builtin'),[message,setMessage]=React.useState(''),[open,setOpen]=React.useState(false),[assets,setAssets]=React.useState<GalleryAsset[]>([])
 const api=useApiGeneration({backend,projectId:'p',notify:setMessage,onBackendChange:setBackend})
 React.useEffect(()=>{void adapter.listPage({projectId:'p',types:['characters']}).then(p=>setAssets([...p.assets]))},[])
 return <main className="studio-control-theme relative min-h-screen overflow-hidden bg-background p-5 text-foreground"><h1>监听配置与图库执行 · 真实本地API验收</h1><p role="status">{message}</p><p data-testid="backend">{backend}</p>
 <Button disabled={!api.configurationReady} onClick={()=>api.changeBackend('api')}>选择 API 后端</Button><Button onClick={()=>api.changeBackend('builtin')}>选择内置后端</Button><Button onClick={()=>setOpen(true)}>应用主图预设</Button>
 {api.configurationError&&<p role="alert">{api.configurationError}</p>}{backend==='api'&&<ApiGenerationWorkspace projectId="p" studio={api}/>}
 <GalleryDerivationDrawer projectId="p" open={open} onOpenChange={setOpen} assets={assets} adapter={adapter} notify={setMessage} onCreated={()=>{}}/>
 </main>
}
createRoot(document.getElementById('root')!).render(<App/>);
