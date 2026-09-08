import * as React from 'react'
import { createRoot } from 'react-dom/client'
import { LazyMotion, domAnimation } from 'motion/react'
import '@/styles/globals.css'
import { GalleryToolbar } from '@/features/gallery/gallery-toolbar'
import { GalleryStyleBrowser } from '@/features/gallery/gallery-style-browser'
import { GallerySelectionBar } from '@/features/gallery/gallery-selection-bar'
import { Button } from '@/components/ui/button'
import { ALL_GALLERY_ASSET_TYPES } from '@/features/gallery/gallery-constants'
const entity = {entityId:'e',name:'小明',defaultStyleId:'default',defaultReason:'默认造型待补图'}
const styles = [
 {galleryStyleId:'default',entityId:'e',name:'校服',entity,assetType:'characters',assetId:'CHAR-001',description:'校服',currentImageId:null},
 {galleryStyleId:'suit',entityId:'e',name:'礼服',entity,assetType:'characters',assetId:'CHAR-002',description:'礼服',currentImageId:'suit-img'},
 {galleryStyleId:'coat',entityId:'e',name:'大衣',entity,assetType:'characters',assetId:'CHAR-003',description:'大衣',currentImageId:'coat-img'},
 {galleryStyleId:'other',entityId:'e',name:'便装',entity,assetType:'characters',assetId:'CHAR-004',description:'便装',currentImageId:'other-img'},
 {galleryStyleId:'fallback',entityId:'e2',name:'常服',entity:{...entity,entityId:'e2',name:'小红',defaultStyleId:'absent'},assetType:'characters',assetId:'CHAR-005',description:'常服',currentImageId:null,coverImageId:'fallback-img'},
 {galleryStyleId:'not-default',entityId:'e3',name:'礼服',entity:{...entity,entityId:'e3',name:'小白',defaultStyleId:'white-default'},assetType:'characters',assetId:'CHAR-006',description:'礼服',currentImageId:'not-default-img'},
 {galleryStyleId:'white-default',entityId:'e3',name:'常服',entity:{...entity,entityId:'e3',name:'小白',defaultStyleId:'white-default'},assetType:'characters',assetId:'CHAR-007',description:'常服',currentImageId:'default-img'},
]
function App(){
 const [query,setQuery]=React.useState(''),[organized,setOrganized]=React.useState(true),[enabledTypes,setTypes]=React.useState(new Set(ALL_GALLERY_ASSET_TYPES)),[selected,setSelected]=React.useState(new Set<string>()),[message,setMessage]=React.useState('')
 return <LazyMotion features={domAnimation}><main className="studio-control-theme dark flex h-dvh min-w-0 flex-col bg-background text-foreground">
 <GalleryToolbar navigation={<><Button size="sm">返回监听</Button><Button size="sm">返修审核</Button></>} actions={<><Button size="sm">系列图库</Button><Button size="sm">导出图库</Button><Button size="sm">导入图片</Button></>} derivationOpen={false} enabledTypes={enabledTypes} showAllTypes={()=>setTypes(new Set(ALL_GALLERY_ASSET_TYPES))} showOnlyType={type=>setTypes(new Set([type]))} query={query} setQuery={setQuery} refresh={()=>{}} refreshing={false} loading={false} projectId="fixture" organized={organized} setOrganized={setOrganized}/>
 <div className="min-h-0 flex-1 overflow-y-auto p-5"><GalleryStyleBrowser styles={styles} organized={organized} query={query} enabledTypes={enabledTypes} selectedImageIds={selected} imageUrl={id=>`data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="180" height="220"><rect width="180" height="220" fill="#243749"/><text x="10" y="110" fill="white">${id}</text></svg>`)}`} onOpen={async s=>setMessage(s.name)} onSelect={async(s,checked)=>setSelected(current=>{const next=new Set(current);if(checked)next.add(s.currentImageId);else next.delete(s.currentImageId);return next})}/></div>
 <GallerySelectionBar count={selected.size} derivationOpen={false} onRevise={()=>setMessage('返修')} onApplyPreset={()=>setMessage('预设')} onClear={()=>setSelected(new Set())}/><output>{message}</output>
 </main></LazyMotion>
}
createRoot(document.getElementById('root')!).render(<App/>);
