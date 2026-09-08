import {pathToFileURL} from 'node:url';
const {chromium}=await import(pathToFileURL('C:/Users/liuzhuonan/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs').href);
const browser=await chromium.launch({channel:'msedge',headless:true});const page=await browser.newPage({viewport:{width:1130,height:890}});
page.on('pageerror',e=>console.log('PAGEERROR',e.message));page.on('response',r=>{if(r.status()>=400)console.log('HTTP',r.status(),r.url())});
try{await page.goto('http://127.0.0.1:4173/__demo/');await page.getByRole('button',{name:'打开图库演示'}).click();await page.getByRole('button',{name:'返修审核',exact:true}).click();await page.getByRole('heading',{name:'返修审核 · 3 个历史版本',exact:true}).waitFor({timeout:90000});console.log(await page.getByRole('region',{name:'返修审核',exact:true}).innerText());await page.screenshot({path:'.scratch/ui-interaction/verification-gallery-4173/revision-review.png'});}finally{await browser.close()}
