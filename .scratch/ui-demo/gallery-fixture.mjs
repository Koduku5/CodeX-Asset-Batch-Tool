import { join } from 'node:path';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { ensureCurrentProjectLayoutV4 } from '../../src/server/project-storage/current-project-layout.mjs';
import { createGalleryService } from '../../src/server/gallery-service.mjs';
import { createGalleryRevisionService } from '../../src/server/gallery-revision-service.mjs';
import { createGalleryRevisionSupervisor } from '../../src/server/gallery-revision-supervisor.mjs';
import { writeCurrentFormalAssets } from '../../src/server/screenplay-pipeline/current-formal-assets.mjs';
import { DEFAULT_TURNAROUND_TEMPLATE } from '../../src/shared/derivation-preset-contract.mjs';
import { complete, hash, put } from '../../tests/support/gallery-product-fixture.mjs';
export async function createDemoGallery(root, projectRoot) {
await mkdir(projectRoot, { recursive: true });
await ensureCurrentProjectLayoutV4(projectRoot);
const resolveProjectRoot = async (projectId) => {
  if (projectId !== 'p') throw new Error('演示项目不存在');
  return projectRoot;
};
const gallery = createGalleryService({ resolveProjectRoot });
const assets = ['校服', '礼服'].map((name, i) => ({ assetId: `CHAR-00${i+1}-EP1`, category:'characters', assetName:`小明（${name}）`, productionNotes:name, scriptSetting:'核实过的剧本设定', sourceOrder:i+1, appearanceCount:1 }));
await writeCurrentFormalAssets(projectRoot, { expectedSha256:null, operationId:'browser', assets });
await writeFile(join(projectRoot,'cache/screenplay/asset-identity-usage.json'), JSON.stringify({version:1,assets:assets.map((a,i)=>({...a,internalEntityId:'xiaoming',internalAssetId:`style-${i}`,entityName:'小明',isDefault:i===0,decision:'new',reason:'确认造型'}))}));
const photos = await Promise.all(['black-coat.png','white-suit.png'].map((name)=>readFile(join(root,'.scratch/ui-showcase/images',name))));
for (const [i,a] of assets.entries()) {
  const sourcePath = `输出/资产图/角色/${a.assetId}.png`;
  await put(projectRoot,sourcePath,photos[i]);
  await gallery.registerReceipt({projectId:'p',receipt:{imageId:`img-${hash(a.assetId)}`,assetId:a.assetId,assetKey:`characters:${a.assetId}`,assetType:'characters',assetName:a.assetName,sourcePath,backend:'imported',prompt:`示例生成提示词：小明（${i === 0 ? '校服' : '礼服'}），成年男性，全身站姿，灰色纯净背景；${i === 0 ? '黑色立领校服，袖口银线清晰连续' : '白色礼服，衣领与袖口整齐'}。保留身份与服装细节，柔和均匀光照。`,promptSource:'exact',inputFingerprint:hash(a.assetId)}});
}
// Status only: no start, reconciliation timer, or model executor is installed.
const supervisor = createGalleryRevisionSupervisor({
  resolveProjectRoot: async (projectId) => ({ rootPath: await resolveProjectRoot(projectId) }),
  scanProjects: async () => [{ rootPath: projectRoot, metadata: { projectId: 'p' } }],
  canDispatchGallery: () => false, canDispatchDerivation: () => false,
});
const revisions=createGalleryRevisionService({galleryService:gallery,supervisor,resolveProjectRoot,materializeProjectRuntime:async()=>{},readPresetState:async()=>({activePresetId:'default',presets:[{id:'default',derivationPresets:[DEFAULT_TURNAROUND_TEMPLATE]}]})});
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

return { galleryService: gallery, galleryRevisionService: revisions };
}
