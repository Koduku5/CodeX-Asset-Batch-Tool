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
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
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
  const derive = async (sourceId, mode, name) => {
    await page.getByRole('button', { name: '衍生这张', exact: true }).click();
    await page.getByRole('region', { name: '选定来源版本' }).getByText(`选定版本：${sourceId}`, { exact: true }).waitFor();
    await page.getByLabel('生成目标', { exact: true }).click();
    await page.getByRole('option', { name: mode === 'free' ? '自由新造型' : '已有目标造型', exact: true }).click();
    if (mode === 'free') {
      await page.getByLabel('新造型名称', { exact: true }).fill(name);
      await page.getByLabel('外观说明', { exact: true }).fill(`${name}，银色衣领与深色面料`);
    } else {
      await page.getByLabel('同一主体的目标造型', { exact: true }).click();
      await page.getByRole('option', { name: new RegExp(`^${name} · CHAR`) }).click();
      assert.match(await page.getByLabel('制作要求（预设带入后可编辑）', { exact: true }).inputValue(), /人工确认/);
    }
    await page.getByLabel('身份延续要求', { exact: true }).fill('保持小明的脸型、发型与比例');
    await page.getByLabel('制作要求（预设带入后可编辑）', { exact: true }).fill(`改为${name}，明确替换旧服装`);
    if (records.length === 0) await page.screenshot({ path: resolve('.scratch/season-gallery/t07-ui-drawer.png') });
    const response = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/derivations'));
    await page.getByRole('button', { name: '生成目标造型', exact: true }).click();
    const r = await response, body = await r.json(); assert.ok(r.ok(), JSON.stringify(body));
    const batch = body.data;
    await json(`/fixture/complete?batchId=${batch.batchId}`, { method: 'POST' });
    const state = await json('/fixture/state');
    const item = state.queue.items.find((item) => item.imageId === batch.imageIds[0]);
    assert.equal(item.sourceReference.imageId, sourceId);
    assert.equal(item.parentImageId, null);
    records.push({ kind: 'derive', batch, submitted: r.request().postDataJSON(), item });
    return item;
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
  for (const external of [false, true]) for (const mode of ['free', 'existing']) {
    await json(`/fixture/reset?external=${external}`);
    const initial = await json('/fixture/state');
    const a = initial.styles.find((style) => style.name === '校服');
    await open(a.galleryStyleId);
    const b = await derive(initial.sourceImageId, mode, '礼服');
    await open(b.imageOwner.galleryStyleId);
    const b2 = await repair(b.imageId);
    await open(b.imageOwner.galleryStyleId, b2);
    const adoption = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes('/current'));
    await page.getByRole('button', { name: '采用此版本', exact: true }).click();
    assert.ok((await adoption).ok());
    await open(b.imageOwner.galleryStyleId);
    await page.getByRole('button', { name: '这是当前采用图片', exact: true }).waitFor();
    const c = await derive(b2, mode, '战损礼服');
    await open(c.imageOwner.galleryStyleId);
    await page.getByRole('button', { name: '查看来源图片', exact: true }).click();
    await page.getByRole('img', { name: '选定的跨造型参考图片' }).waitFor();
    assert.match(await page.getByRole('img', { name: '选定的跨造型参考图片' }).getAttribute('src'), new RegExp(b2));
    await page.keyboard.press('Escape');
    const c2 = await repair(c.imageId);
    await open(c.imageOwner.galleryStyleId, c2);
    const cAdoption = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes('/current'));
    await page.getByRole('button', { name: '采用此版本', exact: true }).click(); assert.ok((await cAdoption).ok());
    const final = await json('/fixture/state');
    assert.equal(final.styles.find((s) => s.galleryStyleId === a.galleryStyleId).currentImageId, a.currentImageId);
    assert.equal(final.styles.find((s) => s.galleryStyleId === b.imageOwner.galleryStyleId).currentImageId, b2);
    assert.equal(final.styles.find((s) => s.galleryStyleId === c.imageOwner.galleryStyleId).currentImageId, c2);
    records.push({ external, mode, final });
    console.log('PASS UI chain', external ? 'external' : 'internal', mode);
  }
  await page.goto(base + '/gallery-check');
  await page.getByRole('switch', { name: '收纳', exact: true }).check();
  await page.getByRole('button', { name: /打开 .* 主体/ }).click();
  await page.evaluate(() => document.documentElement.classList.add('dark'));
  await page.screenshot({ path: resolve('.scratch/season-gallery/t07-ui-desktop.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.screenshot({ path: resolve('.scratch/season-gallery/t07-ui-mobile.png') });
  assert.deepEqual(errors, []);
  await writeFile(resolve('.scratch/season-gallery/t07-ui-evidence.json'), JSON.stringify({ records, errors }, null, 2));
} catch (error) {
  const page = browser.contexts()[0]?.pages()[0];
  if (page) await page.screenshot({ path: resolve('.scratch/season-gallery/t07-ui-failure.png') });
  throw error;
} finally { await browser.close(); }
