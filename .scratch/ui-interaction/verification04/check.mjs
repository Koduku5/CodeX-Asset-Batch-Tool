import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const { chromium } = await import(pathToFileURL(process.argv[2]).href);
const base = 'http://127.0.0.1:4234';
const api = `${base}/api/projects/review-fixture`;
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const page = await browser.newPage({ viewport: { width: 1291, height: 920 } });
const errors = [], posts = [], screenshots = [];
page.on('pageerror', (error) => errors.push(error.message));
page.on('request', (request) => {
  if (request.method() === 'POST' && request.url().startsWith(api)) posts.push({ path: request.url().slice(api.length), body: request.postDataJSON() });
});
const read = async () => (await (await page.request.get(`${api}/production-workbench`)).json()).data;
const clickAndRead = async (button, suffix) => {
  const [response] = await Promise.all([
    page.waitForResponse((response) => response.request().method() === 'POST' && response.url() === `${api}/screenplay-pipeline/review${suffix}`),
    button.click(),
  ]);
  assert.equal(response.status(), 200, await response.text());
  await page.getByRole('status').filter({ hasText: /已保存|已撤销/ }).waitFor();
  return read();
};
try {
  const fresh = await read();
  assert.equal(fresh.review.canInitialize, true, 'restart only the disposable 4234 service before this check');
  assert.equal(fresh.review.canEdit, false);
  await page.goto(`${base}/.scratch/ui-interaction/verification04/workbench.html`);
  await page.getByRole('button', { name: '出图队列检查编辑', exact: true }).click();
  const independent = page.getByRole('button', { name: /^不同实体/ });
  await independent.waitFor();
  assert.equal(await independent.isEnabled(), true);
  assert.equal(await page.getByRole('button', { name: /开始人工核对|开始人工审核/ }).count(), 0);
  assert.deepEqual(posts.map((item) => item.path), ['/screenplay-pipeline/review']);
  const initialized = await read();
  assert.equal(initialized.review.canEdit, true);
  assert.equal(initialized.review.cases.length, fresh.review.cases.length);
  const initialRevision = initialized.review.sourceRevision;
  await page.getByRole('button', { name: '返回监听', exact: true }).click();
  await page.getByRole('button', { name: '出图队列检查编辑', exact: true }).click();
  await independent.waitFor();
  assert.equal(await independent.isEnabled(), true);
  assert.equal(posts.length, 1, 'reopening the same draft must not initialize again');
  assert.deepEqual((await read()).review.sourceRevision, initialRevision);

  for (const width of [1291, 1052, 600]) {
    await page.setViewportSize({ width, height: 920 });
    await page.waitForTimeout(150);
    const layout = await page.evaluate(() => {
      const dialog = document.querySelector('[role="dialog"]');
      const outside = [...dialog.querySelectorAll('button,summary,select,h2,p')].filter((element) => {
        const rect = element.getBoundingClientRect();
        return rect.width > 0 && (rect.right > innerWidth + 1 || rect.left < -1);
      }).map((element) => element.textContent.slice(0, 60));
      return { document: document.documentElement.scrollWidth, dialog: dialog.scrollWidth, viewport: innerWidth, outside };
    });
    assert.ok(layout.document <= width && layout.dialog <= width, JSON.stringify(layout));
    assert.deepEqual(layout.outside, [], `controls overflow at ${width}`);
    const path = `${import.meta.dirname}/review-${width}.png`;
    await page.screenshot({ path, fullPage: true }); screenshots.push(path);
    if (width === 600) {
      await page.getByRole('button', { name: /^同一造型，合并/ }).scrollIntoViewIfNeeded();
      const actionsPath = `${import.meta.dirname}/review-600-actions.png`;
      await page.screenshot({ path: actionsPath }); screenshots.push(actionsPath);
    }
  }
  await page.setViewportSize({ width: 1052, height: 920 });
  const subject = page.locator('article[aria-label^="正在处理："]');
  const evidence = subject.locator('details').filter({ has: page.locator('summary', { hasText: '身份与称呼原文' }) });
  await evidence.locator('summary').click();
  assert.equal(await evidence.getAttribute('open'), '');
  assert.ok((await evidence.locator('blockquote').count()) > 0);
  await page.screenshot({ path: `${import.meta.dirname}/evidence-expanded-1052.png` });
  await evidence.locator('summary').click();

  const ids = initialized.review.cases[0].draftAssetIds;
  const otherBefore = initialized.assets.find((asset) => asset.draftAssetId === ids[1]);
  let current = await clickAndRead(independent, '/command');
  const independentPost = posts.at(-1);
  assert.deepEqual(independentPost.body.command, { type: 'keep_independent', draftAssetIds: [ids[0]] });
  assert.equal(current.assets.length, initialized.assets.length);
  assert.deepEqual(current.assets.find((asset) => asset.draftAssetId === ids[1]).identity, otherBefore.identity);
  assert.equal(current.review.cases.length, 0);
  current = await clickAndRead(page.getByRole('button', { name: '撤销', exact: true }), '/undo');
  assert.equal(current.review.cases.length, 1);
  await page.getByRole('button', { name: /^待核对/ }).click();
  await page.getByRole('button', { name: /^同一造型，合并/ }).click();
  const merge = page.getByRole('dialog', { name: '合并为同一造型', exact: true });
  await merge.waitFor();
  assert.equal(await merge.getByLabel('关系处理方式').count(), 0, 'merge is a dedicated choice, not a generic action menu');
  assert.equal(await merge.locator('select').count(), 1);
  await merge.locator('select').selectOption(ids[1]);
  await page.screenshot({ path: `${import.meta.dirname}/merge-choice-1052.png` });
  current = await clickAndRead(merge.getByRole('button', { name: '保存修改', exact: true }), '/command');
  assert.equal(current.assets.length, initialized.assets.length - 1);
  assert.equal(current.assets.find((asset) => asset.draftAssetId === ids[1]).occurrences.length, 3);
  current = await clickAndRead(page.getByRole('button', { name: '撤销', exact: true }), '/undo');
  assert.equal(current.assets.length, initialized.assets.length);
  assert.equal(current.review.cases.length, 1);
  assert.deepEqual(errors, []);
  const result = { passed: true, initializations: posts.filter((item) => item.path === '/screenplay-pipeline/review').length,
    commandTypes: posts.filter((item) => item.path.endsWith('/command')).map((item) => item.body.command.type),
    undos: posts.filter((item) => item.path.endsWith('/undo')).length, viewports: [1291, 1052, 600], screenshots, errors };
  await writeFile(`${import.meta.dirname}/result.json`, JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result));
} finally { await browser.close(); }
