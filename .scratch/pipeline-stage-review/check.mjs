import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
const { chromium } = await import(pathToFileURL(process.argv[2]).href);
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const page = await browser.newPage({ viewport: { width: 1167, height: 920 } });
page.setDefaultTimeout(60000);
const errors = [];
page.on('pageerror', error => errors.push(error.message));
try {
  await page.goto('http://127.0.0.1:4251/.scratch/pipeline-stage-review/index.html');
  const card = () => page.getByRole('button', { name: /^核验 · 出图队列检查编辑/ });
  await page.getByRole('button', { name: '核验 · 出图队列检查编辑 · 待核验' }).waitFor();
  assert.equal(await page.locator('.command-task-toggle-copy').evaluate(node => node.scrollWidth > node.clientWidth), false, 'the complete review entry label fits');
  assert.equal((await page.request.get('http://127.0.0.1:4251/fixture/admission').then(r => r.json())).allowed, false);
  await card().click();
  const dialog = page.getByRole('dialog', { name: '出图队列检查编辑', exact: true });
  await dialog.waitFor();
  await page.getByText('外部资产表未提供剧本原文。本页核对表内资料与制作说明，保存并锁定后再配置出图。').waitFor();
  assert.equal(await dialog.getByText('世界观总览', { exact: true }).count(), 0);
  const notes = dialog.getByRole('textbox', { name: '制作说明', exact: true });
  await notes.fill('经核验的黑色常服制作说明。');
  await dialog.getByRole('button', { name: '保存制作说明', exact: true }).click();
  await dialog.getByText('已保存制作内容。', { exact: true }).waitFor();
  await dialog.getByRole('button', { name: '锁定出图队列并导出资产表', exact: true }).click();
  await dialog.waitFor({ state: 'detached' });
  await page.getByRole('button', { name: '核验 · 出图队列检查编辑 · 已锁定' }).waitFor();
  assert.equal((await page.request.get('http://127.0.0.1:4251/fixture/admission').then(r => r.json())).allowed, true);
  await page.getByRole('button', { name: '配置出图', exact: true }).click();
  await page.getByRole('status').filter({ hasText: '已触发配置出图入口' }).waitFor();
  await page.getByRole('checkbox').check();
  assert.equal(await card().isEnabled(), true);
  await card().focus(); await page.keyboard.press('Enter'); await dialog.waitFor();
  assert.equal(await notes.inputValue(), '经核验的黑色常服制作说明。');
  await notes.fill('下一批的说明草稿');
  await dialog.getByRole('button', { name: '保存制作说明', exact: true }).click();
  await dialog.getByText('已保存制作内容。', { exact: true }).waitFor();
  await page.keyboard.press('Escape'); await dialog.waitFor({ state: 'detached' });
  await page.getByRole('button', { name: '核验 · 出图队列检查编辑 · 待核验' }).waitFor();
  await page.getByRole('checkbox').uncheck();
  await page.locator('.command-pipeline').getByRole('button', { name: '出图队列检查编辑', exact: true }).waitFor();
  for (const width of [1167, 600]) {
    await page.setViewportSize({ width, height: 920 });
    await page.screenshot({ path: `${import.meta.dirname}/monitor-${width}.png`, fullPage: true });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
    assert.equal(overflow, false, `no horizontal overflow at ${width}`);
  }
  const mutations = (await page.request.get('http://127.0.0.1:4251/fixture/requests').then(r => r.json())).filter(r => r.method !== 'GET');
  assert.ok(mutations.length > 0);
  assert.ok(mutations.every(r => /production-workbench\/production\/(asset|lock)$/.test(r.pathname)), JSON.stringify(mutations));
  assert.deepEqual(errors, []);
  const result = { passed: true, realLocalPublication: true, externalAdmissionBeforeAndAfterLock: true,
    reopenedDuringRunningBatch: true, nextDraftReturnsToReview: true, keyboardEnterAndEscape: true, widths: [1167, 600], mutations, errors };
  await writeFile(`${import.meta.dirname}/result.json`, JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result));
} finally { await browser.close(); }
