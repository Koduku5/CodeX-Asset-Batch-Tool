import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
const {chromium}=await import(pathToFileURL(process.argv[2]).href);
const browser=await chromium.launch({channel:'msedge',headless:true});
const page=await browser.newPage({viewport:{width:1052,height:890}});
const errors=[]; page.on('pageerror',e=>errors.push(e.message));
try {
 await page.goto('http://127.0.0.1:4244/.scratch/ui-interaction/verification14/gallery.html');
 const button=page.getByRole('button',{name:'导出图库',exact:true});
 await button.waitFor(); assert.equal(await button.isDisabled(),true);
 assert.match(await button.getAttribute('title'),/桌面工作台/);
 assert.equal(await page.evaluate(()=>typeof window.kaDesktopBridge),'undefined');
 for (const width of [1052,600]) {
  await page.setViewportSize({width,height:890});
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await page.screenshot({path:`.scratch/ui-interaction/verification14/browser-${width}.png`});
 }
 assert.deepEqual(errors,[]); console.log('PASS: real browser with no native bridge; disabled export and desktop capability explanation; widths 1052/600, no page errors');
} finally {await browser.close()}
