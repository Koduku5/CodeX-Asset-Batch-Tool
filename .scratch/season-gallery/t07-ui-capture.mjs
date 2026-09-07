import { createRequire } from 'node:module';
import { resolve } from 'node:path';
const require = createRequire('C:/Users/liuzhuonan/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/package.json');
const { chromium } = require('playwright');
const browser = await chromium.launch({ channel: 'msedge', headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const { styles } = await (await fetch('http://127.0.0.1:4207/fixture/state')).json();
  const open = async (name) => {
    const style = styles.find((item) => item.name === name);
    await page.goto('http://127.0.0.1:4207/gallery-check');
    await page.getByRole('button', { name: `打开 ${style.entity.name}·${style.name} 造型`, exact: true }).click();
    await page.getByRole('button', { name: '查看造型主图', exact: true }).click();
    return style;
  };
  const c = await open('战损礼服');
  const root = c.images.find((item) => item.parentImageId === null);
  await page.getByRole('list').getByRole('button').filter({ has: page.locator(`img[src*="${root.imageId}"]`) }).click();
  await page.getByRole('button', { name: '查看来源图片', exact: true }).click();
  await page.getByRole('status').getByText('来源图片已删除或不可读取；目标图片及其来源记录仍保留。', { exact: true }).waitFor();
  await page.waitForTimeout(400);
  await page.screenshot({ path: resolve('.scratch/season-gallery/t07-ui-source-deleted.png') });
  await open('校服');
  await page.getByRole('button', { name: '衍生这张', exact: true }).click();
  await page.getByLabel('生成目标', { exact: true }).click();
  await page.getByRole('option', { name: '自由新造型', exact: true }).click();
  await page.getByLabel('新造型名称', { exact: true }).fill('礼服');
  await page.getByLabel('外观说明', { exact: true }).fill('银色衣领与深色面料');
  await page.getByLabel('身份延续要求', { exact: true }).fill('保持小明的脸型、发型与比例');
  await page.getByLabel('制作要求（预设带入后可编辑）', { exact: true }).fill('改为礼服，明确替换旧服装');
  await page.waitForTimeout(400);
  await page.screenshot({ path: resolve('.scratch/season-gallery/t07-ui-drawer.png') });
} finally { await browser.close(); }
