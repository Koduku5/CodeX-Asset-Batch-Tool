import assert from 'node:assert/strict';
import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { build } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
const root=process.cwd();
const result=await build({configFile:false,root,define:{'process.env.NODE_ENV':'"production"'},plugins:[react(),tailwindcss()],resolve:{alias:{'@':path.join(root,'src/ui')}},build:{write:false,minify:false,lib:{entry:path.join(import.meta.dirname,'fixture.tsx'),formats:['iife'],name:'GalleryLayoutFixture'},cssCodeSplit:false}});
const outputs=result.output??result[0].output;
const script=outputs.find(o=>o.type==='chunk').code;
const css=outputs.filter(o=>o.type==='asset'&&o.fileName.endsWith('.css')).map(o=>o.source).join('\n');
const {chromium}=await import(pathToFileURL('C:/Users/liuzhuonan/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs').href);
const browser=await chromium.launch({channel:'msedge',headless:true});
const page=await browser.newPage({viewport:{width:1130,height:890}});
const errors=[];page.on('pageerror',e=>errors.push(e.message));
try {
 await page.setContent('<html><head></head><body><div id="root"></div></body></html>');
 await page.addStyleTag({content:css});await page.addScriptTag({content:script});
 const cards=page.getByRole('region',{name:'项目造型图库'});
 await page.getByRole('button',{name:'打开 小明 主体',exact:true}).waitFor();
 assert.equal(await page.getByRole('button',{name:'查看造型',exact:true}).count(),0);
 assert.equal(await page.getByRole('button',{name:/删除/}).count(),0);
 assert.equal(await page.locator('footer').count(),0);
 for(const [name,expected] of [['小明','suit-img'],['小红','fallback-img'],['小白','default-img']])assert.ok(decodeURIComponent(await page.getByRole('button',{name:`打开 ${name} 主体`,exact:true}).locator('img').getAttribute('src')).includes(expected));
 for(const width of [1130,1052,600]) {
  await page.setViewportSize({width,height:890});await page.waitForTimeout(150);
  const geometry=await page.evaluate(()=>{const nav=document.querySelector('[aria-label="图库导航与操作"]').getBoundingClientRect(),filters=document.querySelector('[aria-label="图库筛选"]').getBoundingClientRect();return{overflow:document.documentElement.scrollWidth>innerWidth,navBottom:nav.bottom,filtersTop:filters.top,badControls:[...document.querySelectorAll('button,input')].filter(e=>{const r=e.getBoundingClientRect();return r.width&& (r.left<0||r.right>innerWidth+1)}).map(e=>e.textContent)}});
  assert.equal(geometry.overflow,false);assert.ok(geometry.filtersTop>=geometry.navBottom);assert.deepEqual(geometry.badControls,[]);
  await page.screenshot({path:path.join(import.meta.dirname,`gallery-${width}.png`)});
 }
 await page.getByRole('button',{name:'打开 小明 主体',exact:true}).click();
 await page.getByRole('checkbox',{name:'选择 小明·礼服',exact:true}).click();
 assert.match(await page.locator('footer').innerText(),/已选择 1 张/);
 await page.getByRole('checkbox',{name:'选择 小明·便装',exact:true}).click({modifiers:['Shift']});
 assert.match(await page.locator('footer').innerText(),/已选择 3 张/);
 await page.getByRole('button',{name:'应用预设',exact:true}).click();assert.equal(await page.locator('output').innerText(),'预设');
 await page.getByRole('button',{name:'返修所选',exact:true}).click();assert.equal(await page.locator('output').innerText(),'返修');
 await page.screenshot({path:path.join(import.meta.dirname,'gallery-selected-600.png')});
 await page.getByRole('button',{name:'取消选择',exact:true}).click();assert.equal(await page.locator('footer').count(),0);
 assert.deepEqual(errors,[]);
 await writeFile(path.join(import.meta.dirname,'result.json'),JSON.stringify({widths:[1130,1052,600],noHorizontalOverflow:true,coverFallbacks:3,shiftRangeCount:3,emptyFooterAbsent:true,selectedActions:true,errors},null,2));
 console.log('PASS: toolbar geometry, cover priority/fallback, card opening, Shift range selection, batch actions, empty footer removal');
} finally {await browser.close();}
