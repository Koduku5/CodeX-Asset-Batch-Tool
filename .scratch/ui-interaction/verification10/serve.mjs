import { createServer as createHttpServer } from 'node:http';
import { createGalleryApiClient } from '../../../src/server/gallery-api-client.mjs';
import { createGalleryGenerationConfigService } from '../../../src/server/gallery-generation-config-service.mjs';
import { createGalleryApiGenerationService } from '../../../src/server/gallery-api-generation-service.mjs';
import { handleGalleryGenerationConfigApiRoute } from '../../../src/server/routes/api/gallery-generation-config-api-route.mjs';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { resolve, join } from 'node:path';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { ensureCurrentProjectLayoutV4 } from '../../../src/server/project-storage/current-project-layout.mjs';
import { createGalleryService } from '../../../src/server/gallery-service.mjs';
import { createGalleryRevisionService } from '../../../src/server/gallery-revision-service.mjs';
import { createGalleryApiRouteHandler } from '../../../src/server/routes/api/gallery-api-routes.mjs';
import { writeCurrentFormalAssets } from '../../../src/server/screenplay-pipeline/current-formal-assets.mjs';
import { DEFAULT_TURNAROUND_TEMPLATE } from '../../../src/shared/derivation-preset-contract.mjs';
import { readImageRevisionQueue } from '../../../engine/scripts/lib/image-revision/queue-store.mjs';
import { complete, hash, put } from '../../../tests/support/gallery-product-fixture.mjs';
import * as http from '../../../src/server/server-http.mjs';
const root = resolve(import.meta.dirname, '../../..');
const projectRoot = await mkdtemp(join(tmpdir(), 'ui10-browser-'));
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
const submitted=[]; let released=false;
const remote=createHttpServer(async(req,res)=>{
 const chunks=[];for await(const chunk of req)chunks.push(chunk);const bytes=Buffer.concat(chunks);
 const send=(value)=>{res.setHeader('content-type','application/json');res.end(JSON.stringify(value))};
 if(req.url==='/api/v1/auth/login')return send({token:'fixture-token'});
 if(req.url==='/api/v1/projects?owner=me')return send([{id:'project-api',name:'远端项目'}]);
 if(req.url==='/api/v1/models')return send(['model-a','model-b'].map(id=>({id,name:id,capability:'image_generation'})));
 if(req.url==='/api/v1/images/upload')return send({url:'/reference.png'});
 if(req.url==='/api/v1/ai/image-gen'){submitted.push(JSON.parse(bytes));return send({task_id:`task-${submitted.length}`})}
 if(req.url?.startsWith('/api/v1/ai/task-result/'))return send(released?{status:'completed',images:['/result.png']}:{status:'processing'});
 if(req.url==='/result.png'){res.setHeader('content-type','image/png');return res.end(photos[1])}
 res.statusCode=404;send({message:'unknown fixture route'});
});
await new Promise(resolve=>remote.listen(0,'127.0.0.1',resolve));
const remoteUrl=`http://127.0.0.1:${remote.address().port}`;
const apiClient=createGalleryApiClient({pollIntervalMs:100});
const configuration=createGalleryGenerationConfigService({resolveProjectRoot:async()=>projectRoot,client:apiClient});
const apiRunner=createGalleryApiGenerationService({resolveProjectRoot:async()=>projectRoot,configuration,client:apiClient});let presets=[{...DEFAULT_TURNAROUND_TEMPLATE},{id:'costume-detail',version:1,title:'服装细节',instruction:'依据当前主图绘制服装细节',outputPurpose:'服装细节',aspectRatio:'4:3'}];
const revisions = createGalleryRevisionService({freezeExecution:configuration.freeze,apiRunner,galleryService:gallery,resolveProjectRoot:async()=>projectRoot,materializeProjectRuntime:async()=>{},readPresetState:async()=>({activePresetId:'default',presets:[{id:'default',derivationPresets:presets}]})});
const handler=createGalleryApiRouteHandler(http);
const server=await createServer({configFile:false,root,plugins:[react(),tailwindcss(),{name:'fixture-api',configureServer(server){server.middlewares.use(async(req,res,next)=>{
  const pathname=new URL(req.url,'http://localhost').pathname;
  try {
    if(pathname==='/fixture/api'){http.sendJson(res,200,{remoteUrl,submitted});return;}
    if(pathname==='/fixture/release'){released=true;await apiRunner.wait({projectId:'p'});await gallery.reconcile({projectId:'p'});http.sendJson(res,200,{ok:true});return;}
    if(pathname.includes('api-default')){http.sendJson(res,200,{ok:true,data:Object.fromEntries(['角色','生物','群演','场景','道具'].map(s=>[s,'fixture template']))});return;}
    if(await handleGalleryGenerationConfigApiRoute({request:req,response:res,pathname,services:{ensureReady:async()=>{},galleryGenerationConfig:configuration},context:http}))return;    if(pathname==='/fixture/complete') {
      const queue=await readImageRevisionQueue(projectRoot);
      for(const item of queue.items) {
        const batches=(await revisions.listDerivationBatches({projectId:'p'})).batches;
        if(batches.find((b)=>b.batchId===item.batchId)?.items.find((i)=>i.imageId===item.imageId)?.status==='completed')continue;
        await complete({root:projectRoot,gallery},item,photos[item.assetId.includes('002')?1:0]);
      }
      http.sendJson(res,200,{ok:true}); return;
    }
    if(pathname==='/fixture/state') { http.sendJson(res,200,{queue:await readImageRevisionQueue(projectRoot),styles:(await gallery.listStyles({projectId:'p'})).styles}); return; }
    if(pathname.startsWith('/api/projects/')) { await handler(req,res,pathname,{galleryService:gallery,galleryRevisionService:revisions}); return; }
    next();
  }catch(e){http.sendJson(res,e.status??500,{ok:false,error:{code:e.code??'ERROR',message:e.message}});}
});}}],resolve:{alias:{'@':resolve(root,'src/ui')}},server:{host:'127.0.0.1',port:4230,strictPort:true}});
await server.listen(); console.log(`UI10 browser 4230, isolated root ${projectRoot}`);
process.on('SIGINT',async()=>{await server.close(); remote.closeAllConnections(); remote.close(); await rm(projectRoot,{recursive:true,force:true});process.exit(0)});
