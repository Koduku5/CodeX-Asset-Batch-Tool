import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
const {chromium}=await import(pathToFileURL(process.argv[2]).href);
const browser=await chromium.launch({channel:'msedge',headless:true});
const page=await browser.newPage({viewport:{width:1052,height:890}});
const errors=[], requests=[];
page.on('pageerror',e=>errors.push(e.message));
page.on('request',r=>{if(r.method()==='POST'&&r.url().includes('derivation-batches'))requests.push(r.postDataJSON())});
try{
 await page.goto('http://127.0.0.1:4230/.scratch/ui-interaction/verification10/gallery.html');
 const baseline = (await(await page.request.get('http://127.0.0.1:4230/fixture/state')).json()).queue.items.length;
 await page.getByRole('checkbox',{name:'勾选小明（校服）'}).check();
 await page.getByRole('checkbox',{name:'勾选小明（礼服）'}).check();
 await page.getByRole('button',{name:'应用预设',exact:true}).click();
 await page.getByRole('button',{name:/角色三视图/}).waitFor();
 for(const width of [1291,1052,600]){
  await page.setViewportSize({width,height:890}); await page.waitForTimeout(300);
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  assert.equal(await page.getByRole('textbox').count(),0);
  await page.screenshot({path:`${import.meta.dirname}/presets-${width}.png`});
 }
 await page.getByRole('button',{name:/角色三视图/}).click();
 await page.getByRole('status').filter({hasText:'已提交 2 张主图'}).waitFor();
 assert.equal(requests.length,1);assert.equal(requests[0].items.length,2);
 assert.deepEqual(Object.keys(requests[0]).sort(),['items','presetId','requestId']);
 const initial=await(await page.request.get('http://127.0.0.1:4230/fixture/state')).json();
 assert.equal(initial.queue.items.length,baseline+2);
 assert.equal(new Set(initial.queue.items.slice(baseline).map(i=>i.sourceReference.imageId)).size,2);
 const mains=initial.styles.map(s=>s.currentImageId);
 await Promise.all([page.waitForResponse(r=>r.url().endsWith('/fixture/complete')&&r.status()===200),page.getByRole('button',{name:'验收：结算测试工作器结果'}).click()]);
 await page.getByRole('region',{name:'补充图片结果'}).getByRole('img').nth(1).waitFor();
 const settled=await(await page.request.get('http://127.0.0.1:4230/fixture/state')).json();
 assert.deepEqual(settled.styles.map(s=>s.currentImageId),mains);
 for(const task of settled.queue.items)assert.ok(settled.styles.find(s=>s.galleryStyleId===task.imageOwner.galleryStyleId).images.some(i=>i.imageId===task.imageId&&i.groupId===task.imageOwner.productId));
 await page.setViewportSize({width:1052,height:890});
 await page.screenshot({path:`${import.meta.dirname}/results-1052.png`});
 await page.getByRole('button',{name:'应用预设',exact:true}).click();
 await page.getByRole('button',{name:/服装细节/}).click();
 await page.getByRole('status').filter({hasText:'已提交 2 张主图 · 服装细节'}).waitFor();
 const second=await(await page.request.get('http://127.0.0.1:4230/fixture/state')).json();
 assert.equal(second.queue.items.length,baseline+4);assert.equal(second.queue.items[baseline+2].parameters.aspectRatio,'4:3');
 assert.deepEqual(errors,[]);
 console.log(JSON.stringify({passed:true,batchCount:2,requestCount:requests.length,taskCount:4,viewports:[1291,1052,600],errors}));
}finally{await browser.close()}



