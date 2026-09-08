import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { resolve, join } from 'node:path';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { ensureCurrentProjectLayoutV4 } from '../../../src/server/project-storage/current-project-layout.mjs';
import { createGalleryImportService } from '../../../src/server/gallery-import-service.mjs';
import { createGalleryService } from '../../../src/server/gallery-service.mjs';
import { createGalleryRevisionService } from '../../../src/server/gallery-revision-service.mjs';
import { createGalleryApiRouteHandler } from '../../../src/server/routes/api/gallery-api-routes.mjs';
import { writeCurrentFormalAssets } from '../../../src/server/screenplay-pipeline/current-formal-assets.mjs';
import { DEFAULT_TURNAROUND_TEMPLATE } from '../../../src/shared/derivation-preset-contract.mjs';
import { complete, hash, put } from '../../../tests/support/gallery-product-fixture.mjs';
import * as http from '../../../src/server/server-http.mjs';
const root = resolve(import.meta.dirname, '../../..');
const projectRoot = await mkdtemp(join(tmpdir(), 'ui12-browser-'));
await ensureCurrentProjectLayoutV4(projectRoot);
const gallery = createGalleryService({ resolveProjectRoot: async () => projectRoot });
const assets = ['校服', '礼服'].map((name, i) => ({ assetId: `CHAR-00${i+1}-EP1`, category:'characters', assetName:`小明（${name}）`, productionNotes:name, scriptSetting:'核实过的剧本设定', sourceOrder:i+1, appearanceCount:1 }));
await writeCurrentFormalAssets(projectRoot, { expectedSha256:null, operationId:'browser', assets });
await writeFile(join(projectRoot,'cache/screenplay/asset-identity-usage.json'), JSON.stringify({version:1,assets:assets.map((a,i)=>({...a,internalEntityId:'xiaoming',internalAssetId:`style-${i}`,entityName:'小明',isDefault:i===0,decision:'new',reason:'确认造型'}))}));
const photos = await Promise.all(['black-coat.png','white-suit.png'].map((name)=>readFile(join(root,'.scratch/ui-showcase/images',name))));
for (const [i,a] of assets.entries()) {
  const sourcePath = `输出/资产图/角色/${a.assetId}.png`;
  await put(projectRoot,sourcePath,photos[i]);
  await gallery.registerReceipt({projectId:'p',receipt:{imageId:`img-${hash(a.assetId)}`,assetId:a.assetId,assetKey:`characters:${a.assetId}`,assetType:'characters',assetName:a.assetName,sourcePath,backend:'imported',prompt:'已保存主图',promptSource:'exact',inputFingerprint:hash(a.assetId)}});
}
const revisions=createGalleryRevisionService({galleryService:gallery,resolveProjectRoot:async()=>projectRoot,materializeProjectRuntime:async()=>{},readPresetState:async()=>({activePresetId:'default',presets:[{id:'default',derivationPresets:[DEFAULT_TURNAROUND_TEMPLATE]}]})});
const mainId=`img-${hash(assets[0].assetId)}`;
const repair=await revisions.createBatch({projectId:'p',imageIds:[mainId],instruction:'修正衣领，保留原服装',requestId:'1'.repeat(32)});
await complete({root:projectRoot,gallery},repair,photos[1]);
const repair2=await revisions.createBatch({projectId:'p',imageIds:[repair.imageIds[0]],instruction:'再调整衣领高度',requestId:'2'.repeat(32)});
await complete({root:projectRoot,gallery},repair2,photos[0]);
const product=await revisions.createDerivation({projectId:'p',imageIds:[mainId],presetId:'character-turnaround',requestId:'3'.repeat(32)});
await complete({root:projectRoot,gallery},product,photos[0]);
const productRepair=await revisions.createBatch({projectId:'p',imageIds:product.imageIds,instruction:'修正三视图肩部比例',requestId:'4'.repeat(32)});
await complete({root:projectRoot,gallery},productRepair,photos[1]);
await put(projectRoot,'.ka/state/gallery/import-staging/external.png',photos[1]);
const external=await gallery.importExternalImage({projectId:'p',importId:'5'.repeat(32),sourceName:'本地服装图片.png',normalizedSourcePath:'.ka/state/gallery/import-staging/external.png'});
await gallery.bindExternalAsset({projectId:'p',externalAssetId:'external-'+ '5'.repeat(32),target:{...assets[1],assetKey:'characters:'+assets[1].assetId,assetType:'characters'}});
const imports=createGalleryImportService({galleryService:gallery,resolveProjectRoot:async()=>projectRoot,materializeProjectRuntime:async()=>{}});
const handler=createGalleryApiRouteHandler(http);
const server=await createServer({configFile:false,root,plugins:[react(),tailwindcss(),{name:'fixture-api',configureServer(server){server.middlewares.use(async(req,res,next)=>{
  const pathname=new URL(req.url,'http://localhost').pathname;
  try {
    if(pathname==='/fixture/state') { http.sendJson(res,200,{mainId,repairId:repair.imageIds[0],repair2Id:repair2.imageIds[0],productId:product.imageIds[0],productRepairId:productRepair.imageIds[0],externalId:external.imageId,styles:(await gallery.listStyles({projectId:'p'})).styles}); return; }
    if(pathname.startsWith('/api/projects/')) { await handler(req,res,pathname,{galleryService:gallery,galleryRevisionService:revisions,galleryImportService:imports}); return; }
    next();
  }catch(e){http.sendJson(res,e.status??500,{ok:false,error:{code:e.code??'ERROR',message:e.message}});}
});}}],resolve:{alias:{'@':resolve(root,'src/ui')}},server:{host:'127.0.0.1',port:4230,strictPort:true}});
await server.listen(); console.log(`UI12 browser 4230, isolated root ${projectRoot}`);
process.on('SIGINT',async()=>{await server.close(); await rm(projectRoot,{recursive:true,force:true});process.exit(0)});
