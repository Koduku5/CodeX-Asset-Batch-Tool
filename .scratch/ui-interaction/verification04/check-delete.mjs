import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { writeFile } from 'node:fs/promises';
const { chromium } = await import(pathToFileURL(process.argv[2]).href);
const origin = `http://127.0.0.1:${process.env.KA_REVIEW_PORT || 4234}`;
const api = `${origin}/api/projects/review-fixture`;
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const page = await browser.newPage({ viewport: { width: 1052, height: 920 } });
const errors = [], commands = [];
page.on('pageerror', (error) => errors.push(error.message));
page.on('request', (request) => { if (request.url() === `${api}/screenplay-pipeline/review/command`) commands.push(request.postDataJSON().command); });
const read = async () => (await (await page.request.get(`${api}/production-workbench`)).json()).data;
try {
  await page.goto(`${origin}/.scratch/ui-interaction/verification04/workbench.html`);
  await page.getByRole('button', { name: '出图队列检查编辑', exact: true }).click();
  const remove = page.getByRole('contentinfo', { name: '审核处置' }).getByRole('button', { name: /^删除「/ });
  await remove.waitFor(); assert.equal(await remove.count(), 1);
  const before = await read();
  const [subjectId, counterpartId] = before.review.cases[0].draftAssetIds;
  const subject = before.assets.find((asset) => asset.draftAssetId === subjectId);
  const counterpart = before.assets.find((asset) => asset.draftAssetId === counterpartId);
  assert.equal(await page.locator('article').getByRole('button', { name: /删除/ }).count(), 0, 'evidence cards have no delete action');
  assert.equal(await remove.getAttribute('aria-label'), `删除「${subject.assetName}」`);
  await page.screenshot({ path: `${import.meta.dirname}/delete-entry-1052.png` });
  await remove.click();
  const confirmation = page.getByRole('alertdialog', { name: `删除${subject.assetName}？`, exact: true });
  await confirmation.waitFor();
  assert.ok((await confirmation.textContent()).includes('对照对象和剧本证据保留'));
  await page.screenshot({ path: `${import.meta.dirname}/delete-confirm-1052.png` });
  // One synthetic HTTP conflict verifies failure handling only; no server data is changed.
  await page.route(`${api}/screenplay-pipeline/review/command`, (route) => route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: { message: '验收注入：审核版本冲突' } }) }), { times: 1 });
  await confirmation.getByRole('button', { name: '确认删除', exact: true }).click();
  await confirmation.getByRole('alert').filter({ hasText: '删除未完成' }).waitFor();
  assert.equal(await confirmation.isVisible(), true);
  assert.equal((await read()).assets.length, before.assets.length);
  const [response] = await Promise.all([
    page.waitForResponse((response) => response.url() === `${api}/screenplay-pipeline/review/command` && response.status() === 200),
    confirmation.getByRole('button', { name: '确认删除', exact: true }).click(),
  ]);
  assert.equal(response.status(), 200);
  await page.getByRole('status').filter({ hasText: '已保存' }).waitFor();
  const deleted = await read();
  assert.equal(deleted.assets.some((asset) => asset.draftAssetId === subjectId), false);
  assert.equal(deleted.assets.length, before.assets.length - 1);
  const afterCounterpart = deleted.assets.find((asset) => asset.draftAssetId === counterpartId);
  for (const field of ['identity', 'scriptEvidence', 'occurrences']) assert.deepEqual(afterCounterpart[field], counterpart[field]);
  assert.deepEqual(commands.at(-1), { type: 'delete', draftAssetId: subjectId });
  await Promise.all([
    page.waitForResponse((response) => response.url() === `${api}/screenplay-pipeline/review/undo` && response.status() === 200),
    page.getByRole('button', { name: '撤销', exact: true }).click(),
  ]);
  await page.getByRole('status').filter({ hasText: '已撤销' }).waitFor();
  const restored = await read();
  assert.equal(restored.assets.length, before.assets.length);
  const restoredSubject = restored.assets.find((asset) => asset.draftAssetId === subjectId);
  assert.deepEqual(restoredSubject.occurrences, subject.occurrences);
  assert.deepEqual(restoredSubject.scriptEvidence, subject.scriptEvidence);
  assert.equal(restored.review.cases.length, before.review.cases.length);
  assert.deepEqual(errors, []);
  await page.getByRole('button', { name: /^待核对/ }).click();
  await page.setViewportSize({ width: 600, height: 920 });
  await remove.scrollIntoViewIfNeeded();
  const bounds = await remove.boundingBox();
  assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= 600);
  await page.screenshot({ path: `${import.meta.dirname}/delete-entry-600.png` });
  // Twenty named DTO cases exercise list navigation only; mutation checks above use the actual single-case service.
  const navigationData = structuredClone(restored);
  navigationData.review.cases = Array.from({ length: 20 }, (_, index) => ({ ...restored.review.cases[0], caseId: `navigation-case-${index}`,
    sides: restored.review.cases[0].sides.map((side) => ({ ...side, assetName: index ? `${side.assetName} · 样例${index + 1}` : side.assetName })) }));
  await page.route(`${api}/production-workbench`, (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, data: navigationData }) }));
  await page.setViewportSize({ width: 1291, height: 920 });
  await page.reload();
  await page.getByRole('button', { name: '出图队列检查编辑', exact: true }).click();
  const groups = page.getByRole('navigation', { name: '待核对对象列表' });
  assert.equal(await groups.getByRole('button').count(), 20);
  assert.ok(await groups.evaluate((element) => element.scrollHeight > element.clientHeight), 'list scrolls independently');
  await page.getByRole('textbox', { name: '搜索待核对对象' }).fill('样例20');
  assert.equal(await groups.getByRole('button').count(), 1);
  await groups.getByRole('button').click();
  await page.getByText('第 20 组 / 共 20 组', { exact: true }).waitFor();
  assert.equal(await groups.getByRole('button').getAttribute('aria-current'), 'true');
  await page.getByRole('textbox', { name: '搜索待核对对象' }).fill('');
  await groups.getByRole('button').first().click();
  await page.getByText('第 1 组 / 共 20 组', { exact: true }).waitFor();
  await page.screenshot({ path: `${import.meta.dirname}/review-list-1291.png` });
  await page.setViewportSize({ width: 600, height: 920 });
  await page.getByRole('button', { name: '待核对列表 · 20', exact: true }).click();
  const drawer = page.getByRole('dialog', { name: '选择待核对对象', exact: true });
  await drawer.getByRole('textbox', { name: '搜索待核对对象' }).fill('样例8');
  assert.equal(await drawer.getByRole('navigation').getByRole('button').count(), 1);
  await page.screenshot({ path: `${import.meta.dirname}/review-list-drawer-600.png` });
  await drawer.getByRole('navigation').getByRole('button').click();
  await page.getByText('第 8 组 / 共 20 组', { exact: true }).waitFor();
  assert.equal(await drawer.count(), 0, 'selection closes the drawer');
  assert.deepEqual(errors, []);
  const result = { passed: true, deleteSubject: subject.assetName, unifiedActionArea: true, evidenceCardsReadOnly: true, narrowViewport: 600, searchableListCases: 20, independentListScroll: true, mobileDrawer: true, failureWindowRetained: true, actualDeletes: 1, undo: 1, counterpartUnchanged: true, evidenceRestored: true, errors };
  await writeFile(`${import.meta.dirname}/delete-result.json`, JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result));
} finally { await browser.close(); }
