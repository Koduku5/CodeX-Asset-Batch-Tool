import {pathToFileURL} from 'node:url';
import {writeFile} from 'node:fs/promises';
const {chromium}=await import(pathToFileURL('C:/Users/liuzhuonan/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs').href);
const browser=await chromium.launch({channel:'msedge',headless:true});
const page=await browser.newPage({viewport:{width:1130,height:890}});
page.on('pageerror',e=>console.log('PAGEERROR',e.message));
page.on('response',r=>{if(r.status()>=400)console.log('HTTP',r.status(),r.url())});
try{
 await page.goto('http://127.0.0.1:4173/__demo/');
 await page.getByRole('button',{name:'打开图库演示'}).click();
 await page.getByRole('button',{name:/打开 小明/}).first().waitFor({timeout:90000});
 console.log(await page.locator('body').innerText());
 console.log('BUTTONS',await page.getByRole('button').evaluateAll(ns=>ns.map(n=>({name:n.getAttribute('aria-label'),text:n.textContent}))));
 await page.getByRole('button',{name:/打开 小明.*校服/}).click();
 await page.waitForTimeout(1500);
 console.log('DETAIL',await page.locator('body').innerText());
 await page.screenshot({path:'.scratch/ui-interaction/verification-gallery-4173/inspect.png'});
}finally{await browser.close();}
