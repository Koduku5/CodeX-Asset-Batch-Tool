import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
const {chromium}=await import(pathToFileURL('C:/Users/liuzhuonan/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs').href);
const browser=await chromium.launch({channel:'msedge',headless:true});const context=await browser.newContext({viewport:{width:1130,height:890},permissions:['clipboard-read','clipboard-write']});const page=await context.newPage();
const requests=[],failures=[],errors=[],geometry=[];
page.on('pageerror',e=>errors.push(e.message));page.on('request',r=>{if(r.url().includes('/api/'))requests.push({url:r.url(),method:r.method()})});page.on('response',r=>{if(r.status()>=400)failures.push({url:r.url(),status:r.status()})});
async function shot(name){if(await page.locator('[aria-label="大图与历史版本"] img').count())await page.waitForFunction(()=>{const image=document.querySelector('[aria-label="大图与历史版本"] img');return image?.complete&&image.naturalWidth>0});if(name==='external-no-prompt')await page.waitForTimeout(700);await page.screenshot({path:join(import.meta.dirname,`${name}.png`)});}
async function checkGeometry(label){const value=await page.evaluate(()=>{const rect=e=>{const r=e.getBoundingClientRect();return{x:r.x,y:r.y,width:r.width,height:r.height,right:r.right,bottom:r.bottom}};return{width:innerWidth,height:innerHeight,overflow:document.documentElement.scrollWidth>innerWidth,frames:document.querySelectorAll('iframe').length,workspace:rect(document.querySelector('[aria-label="项目图库工作区"]')),dialogs:[...document.querySelectorAll('[role="dialog"][data-state="open"]')].map(rect)}});assert.equal(value.overflow,false);assert.equal(value.frames,0);assert.ok(value.workspace.height>500);assert.ok(value.workspace.bottom<=890+1);for(const d of value.dialogs){assert.ok(d.x>=-1&&d.right<=value.width+1);assert.ok(d.y>=-1&&d.bottom<=890+1);}geometry.push({label,...value});}
try{
 await page.goto('http://127.0.0.1:4173/__demo/');await page.getByRole('button',{name:'打开图库演示'}).click();await page.getByRole('button',{name:'打开 小明·校服 造型',exact:true}).waitFor({timeout:90000});
 await page.getByText('返修批次列表暂时不可用',{exact:true}).waitFor({state:'hidden'});
 await page.waitForTimeout(400);
 const pill=await page.getByRole('tablist',{name:'按资产类型筛选'}).evaluate(root=>{const indicator=root.querySelector('span');return{width:indicator.getBoundingClientRect().width,background:getComputedStyle(indicator).backgroundColor,color:getComputedStyle(root.querySelector('[aria-selected="true"]')).color}});
 assert.ok(pill.width>25);assert.equal(pill.background,'rgb(239, 239, 237)');assert.equal(pill.color,'rgb(9, 9, 9)');
 assert.equal(await page.locator('footer[aria-label="已选图片批量操作"]').count(),0);
 for(const width of [1130,1052,600]){await page.setViewportSize({width,height:890});await page.waitForTimeout(200);await checkGeometry(`gallery-${width}`);await shot(`gallery-${width}`);}
 await page.setViewportSize({width:1130,height:890});
 await page.getByRole('checkbox',{name:'选择 小明·校服',exact:true}).click();await page.locator('footer[aria-label="已选图片批量操作"]').waitFor();assert.match(await page.locator('footer[aria-label="已选图片批量操作"]').innerText(),/已选择 1 张/);
 assert.equal(await page.locator('footer[aria-label="已选图片批量操作"]').getByRole('button',{name:'应用预设',exact:true}).count(),1);assert.equal(await page.locator('footer[aria-label="已选图片批量操作"]').getByRole('button',{name:'返修所选',exact:true}).count(),1);
 await shot('gallery-selected');await page.getByRole('button',{name:'取消选择',exact:true}).click();assert.equal(await page.locator('footer[aria-label="已选图片批量操作"]').count(),0);
 await page.getByRole('button',{name:'打开 小明·校服 造型',exact:true}).click();await page.getByRole('button',{name:'查看造型主图',exact:true}).click();
 const prompt=page.locator('[aria-label="完整生成提示词"]');await prompt.waitFor();const text=await prompt.innerText();assert.match(text,/示例生成提示词/);
 const expected=await page.evaluate(async()=>{const catalog=await(await fetch('/api/projects/p/gallery')).json();const asset=catalog.data.assets.find(a=>a.assetName==='小明（校服）');return(await(await fetch(`/api/projects/p/gallery/${asset.currentImageId}`)).json()).data.prompt});assert.equal(text,expected);
 await page.getByRole('button',{name:'复制完整提示词',exact:true}).click();assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),expected);
 for(const width of [1130,1052,600]){await page.setViewportSize({width,height:890});await page.waitForTimeout(200);assert.ok(await prompt.isVisible());await checkGeometry(`detail-${width}`);await shot(`detail-${width}`);}
 await page.setViewportSize({width:1130,height:890});await page.getByRole('button',{name:'返回造型图片',exact:true}).click();await page.keyboard.press('Escape');await page.getByRole('dialog').waitFor({state:'hidden'});
 await page.getByRole('button',{name:'打开 本地服装图片 造型',exact:true}).click();await page.getByRole('button',{name:'查看造型主图',exact:true}).click();await page.getByText('这张导入图片未附带提示词。',{exact:true}).waitFor();assert.equal(await page.getByRole('button',{name:'复制完整提示词',exact:true}).count(),0);await shot('external-no-prompt');
 await page.getByRole('button',{name:'返回造型图片',exact:true}).click();await page.keyboard.press('Escape');await page.getByRole('dialog').waitFor({state:'hidden'});
 await page.getByRole('button',{name:'返修审核',exact:true}).click();await page.getByRole('heading',{name:'返修审核 · 3 个历史版本',exact:true}).waitFor();assert.equal(await page.getByRole('region',{name:'返修审核',exact:true}).getByRole('article').count(),3);await shot('revision-review');
 assert.ok(!requests.some(r=>r.method!=='GET'));assert.deepEqual(errors,[]);assert.deepEqual(failures,[]);
 await writeFile(join(import.meta.dirname,'gallery-result.json'),JSON.stringify({passed:true,geometry,requests,failures,errors,promptCopiedExactly:true,importedPromptUnavailable:true,historyCount:3},null,2));console.log('PASS real same-origin gallery prompt/copy/import/revision/selection/bounds');
}catch(error){await shot('gallery-failure');console.log('STATE',await page.locator('body').innerText());console.log('FAILURES',failures,errors);throw error}finally{await browser.close()}
