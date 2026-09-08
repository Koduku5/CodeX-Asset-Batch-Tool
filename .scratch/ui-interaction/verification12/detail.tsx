import * as React from 'react'
import { createRoot } from 'react-dom/client'
import '@/styles/globals.css'
import { GalleryLightbox } from '@/features/gallery/gallery-lightbox'
import { useGallery } from '@/features/gallery/use-gallery'
import { GalleryAdapter } from '@/services/gallery-adapter.mjs'
import { Button } from '@/components/ui/button'
const adapter = new GalleryAdapter()
function App(){
 const [message,setMessage]=React.useState(''),[broken,setBroken]=React.useState(false)
 const notify=React.useCallback((value:string)=>setMessage(value),[])
 const gallery=useGallery({adapter,notify,open:true,projectId:'p'})
 const asset=React.useMemo(()=>gallery.lightboxAsset && broken ? {...gallery.lightboxAsset,versions:gallery.lightboxAsset.versions.map(v=>({...v,integrityStatus:'missing' as const,lineageStatus:'missing_parent' as const}))}:gallery.lightboxAsset,[gallery.lightboxAsset,broken])
 const imageUrl=(imageId:string)=>adapter.imageUrl({projectId:'p',imageId})
 return <main className="studio-control-theme min-h-screen bg-background p-5 text-foreground">
  <h1>图片详情验收 · 独立样例项目</h1><p role="status">{message}</p>
  <Button onClick={()=>{setBroken(false);gallery.openLightbox('CHAR-001-EP1')}}>查看校服资产</Button>
  <Button onClick={()=>{setBroken(false);gallery.openLightbox('CHAR-002-EP1')}}>查看外部绑定</Button>
  <Button onClick={()=>{setBroken(true);gallery.openLightbox('CHAR-001-EP1')}}>查看缺失图片状态</Button>
  <GalleryLightbox open={!!asset} onOpenChange={gallery.setLightboxOpen} asset={asset} primaryGroup={gallery.lightboxPrimaryGroup} imageGroups={gallery.lightboxGroups} organized={false}
   imageGroupLoading={gallery.lightboxImageGroupLoading} imageGroupError={gallery.lightboxImageGroupError} retryImageGroup={gallery.retryLightboxImageGroup}
   imageUrl={imageUrl} thumbnailUrl={imageUrl} hasMoreVersions={gallery.hasMoreVersions} versionsLoading={gallery.lightboxVersionsLoading} versionError={gallery.lightboxVersionError} loadMoreVersions={gallery.loadMoreVersions}
   detailsByImageId={gallery.detailsByImageId} detailLoadingIds={gallery.detailLoadingIds} detailErrors={gallery.detailErrors} loadImageDetail={gallery.loadImageDetail}
   onSetCurrent={gallery.setCurrentVersion} updatingImageId={gallery.updatingImageId} notify={notify}
   onRevise={(_,id)=>notify(`返修具体图片:${id}`)} onDerive={(_,id)=>notify(`预设来源:${id}`)}
   onDelete={async(_,imageId,scope)=>{await adapter.deleteGalleryImages({projectId:'p',imageId,scope});await gallery.refresh();notify(`已删除:${scope}:${imageId}`)}}
   onImportVersion={()=>notify('导入到当前资产')} onBindExternal={()=>notify('绑定项目资产')} onChooseExternal={()=>notify('选择外部资产')}
   onUnbindExternal={async externalAssetId=>{await adapter.unbindExternalAsset({projectId:'p',externalAssetId});gallery.setLightboxOpen(false);await gallery.refresh();notify('已解除外部绑定')}} />
 </main>
}
createRoot(document.getElementById('root')!).render(<App/>);
