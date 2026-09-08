import * as React from 'react'
import { createRoot } from 'react-dom/client'
import '@/styles/globals.css'
import { GalleryDerivationDrawer } from '@/features/gallery/gallery-derivation-drawer'
import { GalleryAdapter } from '@/services/gallery-adapter.mjs'
import type { GalleryAsset } from '@/features/gallery/gallery-types'
import { Button } from '@/components/ui/button'
const adapter = new GalleryAdapter()
function App(){
 const [assets,setAssets]=React.useState<GalleryAsset[]>([]),[selected,setSelected]=React.useState<string[]>([]),[open,setOpen]=React.useState(false),[message,setMessage]=React.useState('')
 const [results,setResults]=React.useState<{imageId:string,name:string}[]>([])
 const refresh=async()=>{const page=await adapter.listPage({projectId:'p',types:['characters']});setAssets([...page.assets]);const state=await(await fetch('/fixture/state')).json();setResults(state.styles.flatMap((s:any)=>s.images.filter((i:any)=>i.outputPurpose!=='primary').map((i:any)=>({imageId:i.imageId,name:`${s.name} · ${i.derivation?.presetTitle}`}))))}
 React.useEffect(()=>{void refresh()},[])
 return <main className="studio-control-theme relative min-h-screen overflow-hidden bg-background p-5 text-foreground"><h1 className="text-xl font-semibold">预设执行验收 · 隔离项目</h1><p className="mb-5 text-sm text-muted-foreground">正式组件及API，测试工作器回填已有样例原图；不调用付费生成。</p>
 <div role="status">{message}</div><div className="flex flex-wrap gap-4">{assets.map(a=><label key={a.assetId} className="block w-40 rounded-lg border p-2"><img className="h-52 w-full object-contain" src={adapter.imageUrl({projectId:'p',imageId:a.currentImageId})} alt={a.assetName}/><span className="block">{a.assetName}</span><input type="checkbox" aria-label={`勾选${a.assetName}`} checked={selected.includes(a.assetId)} onChange={e=>setSelected(ids=>e.target.checked?[...ids,a.assetId]:ids.filter(id=>id!==a.assetId))}/></label>)}</div>
 <Button className="mt-4" onClick={()=>setOpen(true)}>应用预设</Button><Button className="ml-2" onClick={async()=>{await fetch('/fixture/complete',{method:'POST'});await refresh()}}>验收：结算测试工作器结果</Button>
 <section aria-label="补充图片结果" className="mt-5 flex flex-wrap gap-3">{results.map((r)=><figure key={r.imageId}><img src={adapter.imageUrl({projectId:'p',imageId:r.imageId})} alt={r.name} className="h-48 w-40 object-contain"/><figcaption>{r.name}</figcaption></figure>)}</section>
 <GalleryDerivationDrawer open={open} onOpenChange={setOpen} projectId="p" assets={assets.filter(a=>selected.includes(a.assetId))} adapter={adapter} notify={setMessage} onCreated={refresh}/></main>
}
createRoot(document.getElementById('root')!).render(<App/>);


