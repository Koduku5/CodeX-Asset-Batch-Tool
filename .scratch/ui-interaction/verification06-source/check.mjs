import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
const { chromium } = await import(pathToFileURL(process.argv[2]).href);
const browser = await chromium.launch({channel:'msedge',headless:true});
const page = await browser.newPage({viewport:{width:1052,height:890}});
const errors=[];page.on('pageerror',error=>errors.push(error.message));
try {
  await page.goto('http://127.0.0.1:4237/.scratch/ui-interaction/verification06-source/config.html');
  await page.getByRole('combobox',{name:'出图限制数量',exact:true}).waitFor();
  for(const width of [1052,600]) {
    await page.setViewportSize({width,height:890});
    assert.equal(await page.getByRole('button',{name:/根据资产表建立批量队列/}).count(),0);
    assert.equal(await page.locator('input[type=file][accept*=xlsx]').count(),0);
    await page.getByRole('combobox',{name:'制作风格',exact:true}).waitFor();
    await page.getByRole('combobox',{name:'内置 ImageGen 出图窗口',exact:true}).waitFor();
    await page.screenshot({path:`${import.meta.dirname}/configuration-${width}.png`});
  }
  await page.getByRole('combobox',{name:'出图限制数量',exact:true}).click();
  await page.getByRole('option',{name:'最多 10 张',exact:true}).click();
  assert.match(await page.getByRole('combobox',{name:'出图限制数量',exact:true}).innerText(),/10/);
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({passed:true,actualGenerationWorkspace:true,noWorkbookUpload:true,limitEdited:true,widths:[1052,600],errors}));
} finally { await browser.close(); }
