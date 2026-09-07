import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { writeFile } from 'node:fs/promises';
const require = createRequire('C:/Users/liuzhuonan/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/package.json');
const { chromium } = require('playwright');
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const base = 'http://127.0.0.1:4207';
const json = async (path, init) => { const r = await fetch(base + path, init); const body = await r.json(); assert.ok(r.ok, JSON.stringify(body)); return body; };
const records = [], errors = [];
try {
  let page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.on('pageerror', (error) => errors.push(error.message));
  const open = async (styleId, imageId) => {
    await page.goto(base + '/gallery-check');
    const { styles } = await json('/fixture/state');
    const style = styles.find((item) => item.galleryStyleId === styleId);
    await page.getByRole('button', { name: `打开 ${style.entity.name}·${style.name} 造型`, exact: true }).filter({ has: page.locator(`img[src*="${style.currentImageId}"]`) }).click();
    await page.getByRole('button', { name: '查看造型主图', exact: true }).click();
    await page.getByRole('region', { name: '大图与历史版本' }).waitFor();
    if (imageId) await page.getByRole('list').getByRole('button').filter({ has: page.locator(`img[src*="${imageId}"]`) }).click();
  };
  const repair = async (sourceId) => {
    await page.getByRole('button', { name: '返修这张', exact: true }).click();
    await page.getByLabel('统一返修意见', { exact: true }).fill('修改银色衣领，保留礼服设计');
    const response = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/revisions'));
    await page.getByRole('button', { name: '创建返修批次', exact: true }).click();
    const r = await response, body = await r.json(); assert.ok(r.ok(), JSON.stringify(body));
    assert.deepEqual(r.request().postDataJSON().imageIds, [sourceId]);
    await json(`/fixture/complete?batchId=${body.data.batchId}&repair=1`, { method: 'POST' });
    records.push({ kind: 'repair', batch: body.data });
    return body.data.imageIds[0];
  };

  const before = await json('/fixture/state');
  const b = before.styles.find((s) => s.name === '礼服');
  const c = before.styles.find((s) => s.name === '战损礼服');
  const cRoot = c.images.find((image) => image.parentImageId === null);
  await open(b.galleryStyleId);
  page.once('dialog', (dialog) => dialog.accept());
  const deletion = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/deletions'));
  await page.getByRole('button', { name: '删除该资产全部图片', exact: true }).click();
  assert.ok((await deletion).ok());
  // Image IDs are immutable and cached for a year. A fresh context proves the
  // deleted source is unavailable on the server, rather than reusing B's cache.
  await page.context().close();
  page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.on('pageerror', (error) => errors.push(error.message));
  await open(c.galleryStyleId, cRoot.imageId);
  await page.getByRole('button', { name: '查看来源图片', exact: true }).click();
  await page.getByText('来源图片已删除或不可读取；目标图片及其来源记录仍保留。', { exact: true }).waitFor();
  await page.screenshot({ path: resolve('.scratch/season-gallery/t07-ui-source-deleted.png') });
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '返修这张', exact: true }).waitFor();
  const further = await repair(cRoot.imageId);
  const after = await json('/fixture/state');
  assert.equal(after.styles.find((s) => s.galleryStyleId === c.galleryStyleId).currentImageId, c.currentImageId);
  assert.ok(after.styles.find((s) => s.galleryStyleId === c.galleryStyleId).images.some((image) => image.imageId === further));
  assert.equal(after.styles.find((s) => s.name === '校服').currentImageId, before.sourceImageId);
  assert.deepEqual(errors, []);
  await writeFile(resolve('.scratch/season-gallery/t07-ui-lifecycle-evidence.json'), JSON.stringify({ before, after, further, errors }, null, 2));
  console.log('PASS UI source B deletion: C remains visible, source snapshot remains, C history can still be revised, A unchanged');
} catch (error) {
  const page = browser.contexts()[0]?.pages()[0];
  if (page) await page.screenshot({ path: resolve('.scratch/season-gallery/t07-ui-failure.png') });
  throw error;
} finally { await browser.close(); }
