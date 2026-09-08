import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
const {chromium}=await import(pathToFileURL('C:/Users/liuzhuonan/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs').href);
const browser=await chromium.launch({channel:'msedge',headless:true});const page=await browser.newPage({viewport:{width:1130,height:890}});
const requests=[],failures=[],errors=[],geometry=[];
page.on('pageerror',e=>errors.push(e.message));page.on('request',r=>{if(r.url().includes('/api/'))requests.push({url:r.url(),method:r.method()})});page.on('response',r=>{if(r.status()>=400)failures.push({url:r.url(),status:r.status()})});
async function shot(name){await page.screenshot({path:join(import.meta.dirname,`${name}.png`)});}
try{
 await page.goto('http://127.0.0.1:4173/__demo/');await page.getByRole('button',{name:'出图队列检查编辑'}).click();
 await page.getByText('黑帽男子（黑色校服）',{exact:true}).waitFor();
 assert.equal(await page.locator('iframe').count(),0);
 const snapshot=await page.evaluate(async()=>await(await fetch('/api/projects/review-fixture/production-workbench')).json());
 const review=snapshot.data.review.cases[0];assert.equal(review.sides.length,2);
 await page.getByRole('button',{name:/身份与称呼原文/}).first().click();
 const reviewReader=page.getByRole('region',{name:'黑帽男子（黑色校服） 阅读区',exact:true});await reviewReader.waitFor();
 const text=await reviewReader.innerText();for(const evidence of review.sides.find(s=>s.assetName.includes('黑帽')).identityEvidence)assert.ok(text.includes(evidence.text));
 assert.equal(await page.getByRole('button',{name:/身份与称呼原文/}).count(),1);
 await page.getByRole('button',{name:'收起黑帽男子（黑色校服）阅读'}).click();
 await page.getByRole('button',{name:/完整队列 4/}).click();
 const nav=page.getByRole('navigation',{name:'主体与造型制作清单'});
 await nav.getByRole('button',{name:/小明（黑色校服）/}).click();
 assert.match(await page.locator('[aria-label="已选关系对象"]').innerText(),/按住 Shift/);
 const expected=snapshot.data.assets.find(a=>a.assetName==='小明（黑色校服）');
 for(const width of [1130,1052,600]){
  await page.setViewportSize({width,height:890});await page.waitForTimeout(150);
  await page.getByRole('button',{name:/主体与设定原文/}).click();
  const reader=page.getByRole('region',{name:'小明（黑色校服） 阅读区',exact:true});await reader.waitFor();
  for(const evidence of expected.scriptEvidence)assert.ok((await reader.innerText()).includes(evidence.text));
  const bounds=await page.evaluate(()=>{const rect=e=>{const r=e.getBoundingClientRect();return{x:r.x,y:r.y,width:r.width,height:r.height,right:r.right,bottom:r.bottom}};return{width:innerWidth,height:innerHeight,overflow:document.documentElement.scrollWidth>innerWidth,dialog:rect(document.querySelector('[role="dialog"]')),workspace:rect(document.querySelector('[data-evidence-workspace]')),reader:rect(document.querySelector('.evidence-reading-pane')),selection:rect(document.querySelector('[aria-label="已选关系对象"]'))}});
  assert.equal(bounds.overflow,false);assert.ok(Math.abs(bounds.dialog.height-890)<2);assert.ok(Math.abs(bounds.dialog.width-width)<2);
  for(const key of ['x','y','width','height'])assert.ok(Math.abs(bounds.workspace[key]-bounds.reader[key])<2,`${width} reader ${key}`);
  assert.ok(bounds.reader.bottom<=bounds.selection.y+1);geometry.push(bounds);
  await shot(`queue-reader-${width}`);await page.getByRole('button',{name:'收起小明（黑色校服）阅读'}).click();
 }
 await page.setViewportSize({width:1130,height:890});
 await nav.getByRole('button',{name:/小明（黑色校服）/}).click({modifiers:['Shift']});await nav.getByRole('button',{name:/黑帽男子（黑色校服）/}).click({modifiers:['Shift']});
 assert.match(await page.locator('[aria-label="已选关系对象"]').innerText(),/已选 2 \/ 2/);assert.equal(await page.locator('[aria-label="完整队列资料卡"] > div').count(),2);
 await nav.getByRole('button',{name:/小明（白色礼服）/}).click();assert.equal(await page.locator('[aria-label="完整队列资料卡"] > div').count(),1);assert.match(await page.locator('[aria-label="已选关系对象"]').innerText(),/已选 2 \/ 2/);
 await page.getByRole('button',{name:'返回监听',exact:true}).click();
 await page.getByRole('link',{name:'返回正式监听工作台'}).click();await page.waitForURL('http://127.0.0.1:4173/');
 const unscoped=await page.evaluate(async()=>{const result=await fetch('/api/projects');return{url:result.url,status:result.status,fetchText:globalThis.fetch.toString()}});
 assert.equal(unscoped.url,'http://127.0.0.1:4173/api/projects');assert.ok(!unscoped.fetchText.includes('演示请求必须'));
 assert.ok(!requests.some(r=>r.method!=='GET'));assert.deepEqual(errors,[]);assert.deepEqual(failures,[]);
 await writeFile(join(import.meta.dirname,'queue-result.json'),JSON.stringify({passed:true,geometry,requests,failures,errors,unscoped},null,2));console.log('PASS queue identity evidence, workspace reader geometry, selection semantics, document fetch isolation reset');
}catch(error){await shot('queue-failure');console.log('STATE',await page.locator('body').innerText());throw error}finally{await browser.close()}
