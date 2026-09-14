import { WpfCdpSession } from './wpf-cdp-session.mjs';

const [portValue = '9283', projectLabel = '图库性能基线副本', restoreLabel = '全民求生，我在诡异末世养女仆', mode = 'full'] = process.argv.slice(2);
const session = await WpfCdpSession.connect(Number(portValue));
await session.send('Runtime.enable');
await session.send('Performance.enable');

const literal = (value) => JSON.stringify(value);
const visibleButton = (label) => `(() => [...document.querySelectorAll('button')].some((button) => button.textContent.trim() === ${literal(label)} && !button.disabled && button.getClientRects().length))()`;
const clickButton = (label) => session.evaluate(`(() => { const button = [...document.querySelectorAll('button')].find((item) => item.textContent.trim() === ${literal(label)} && !item.disabled && item.getClientRects().length); if (!button) return false; button.click(); return true })()`);
const selectProject = async (label) => {
  await session.waitFor(`Boolean(document.querySelector('button[aria-label=${literal(label)}]'))`, 15_000);
  await session.evaluate(`document.querySelector('button[aria-label=${literal(label)}]').click()`);
  await session.waitFor(`document.querySelector('button[aria-label=${literal(label)}]')?.getAttribute('aria-selected') === 'true'`, 20_000);
  await session.waitFor(visibleButton('图库'), 20_000);
};
const clearEntries = () => session.evaluate(`performance.clearResourceTimings()`);
const evidence = () => session.evaluate(`(() => ({
  heap: performance.memory ? { used: performance.memory.usedJSHeapSize, total: performance.memory.totalJSHeapSize, limit: performance.memory.jsHeapSizeLimit } : null,
  resources: performance.getEntriesByType('resource').filter((entry) => entry.name.includes('/gallery')).map((entry) => ({
    name: new URL(entry.name).pathname, durationMs: entry.duration, transferBytes: entry.transferSize,
    encodedBytes: entry.encodedBodySize, decodedBytes: entry.decodedBodySize,
  })),
}))()`);
const openGallery = async () => {
  await clearEntries();
  const started = performance.now();
  if (!await clickButton('图库')) throw new Error('gallery button unavailable');
  await session.waitFor(`Boolean(document.querySelector('[aria-label="项目图库工作区"]'))`, 30_000);
  const shellMs = performance.now() - started;
  await session.waitFor(`document.querySelector('[aria-label="项目图库工作区"] main')?.getAttribute('aria-busy') === 'false'`, 60_000);
  const settledMs = performance.now() - started;
  const firstImageMs = await session.waitFor(`[...document.querySelectorAll('[aria-label="项目图库工作区"] img')].some((image) => image.complete && image.naturalWidth > 0)`, 60_000);
  return { shellMs, settledMs, firstImageMs: settledMs + firstImageMs, evidence: await evidence() };
};
const closeGallery = async () => {
  if (await session.evaluate(`Boolean(document.querySelector('[aria-label="项目图库工作区"]'))`)) {
    if (!await clickButton('返回监听')) throw new Error('return-to-monitor button unavailable');
    await session.waitFor(`!document.querySelector('[aria-label="项目图库工作区"]')`, 15_000);
  }
};

const result = { target: session.target, projectLabel, initial: null, reopen: [], pointImage: null, history: null, rendererMetrics: null };
try {
  await closeGallery();
  await selectProject(projectLabel);
  result.initial = await openGallery();
  if (mode === 'full') {
    for (let index = 0; index < 5; index += 1) {
      await closeGallery();
      result.reopen.push(await openGallery());
    }
  }

  if (mode !== 'history-only' && mode !== 'open-only') {
    const openedLabel = await session.evaluate(`(() => { const button = document.querySelector('[aria-label="项目图库工作区"] button[aria-label^="打开 "]'); if (!button) return null; const label = button.getAttribute('aria-label'); button.click(); return label })()`);
    if (openedLabel?.endsWith('主体')) {
      await session.waitFor(`Boolean(document.querySelector('[aria-label="项目图库工作区"] button[aria-label$="造型"]'))`, 5_000);
      await session.evaluate(`document.querySelector('[aria-label="项目图库工作区"] button[aria-label$="造型"]')?.click()`);
    }
    const pointStarted = performance.now();
    try {
      await session.waitFor(`Boolean(document.querySelector('[aria-label="大图与历史版本"]'))`, 120_000);
      const shellMs = performance.now() - pointStarted;
      const previewWaitMs = await session.waitFor(`[...document.querySelectorAll('[aria-label="大图与历史版本"] img')].some((image) => image.src.includes('/content') && image.complete && image.naturalWidth > 0)`, 60_000);
      result.pointImage = { openedLabel, shellMs, originalMs: shellMs + previewWaitMs, evidence: await evidence() };
      await session.evaluate(`document.querySelector('[aria-label="大图与历史版本"]')?.closest('[role="dialog"]')?.querySelector('button[aria-label="关闭对话框"]')?.click()`);
      await session.waitFor(`!document.querySelector('[aria-label="大图与历史版本"]')`, 15_000);
    } catch (error) {
      result.pointImage = { openedLabel, timedOutMs: performance.now() - pointStarted, error: error.message, evidence: await evidence() };
    }
  }
  if (mode !== 'point-only' && mode !== 'open-only') {
    await session.evaluate(`document.querySelector('button[aria-label="返修审核"]')?.click()`);
    const historyStarted = performance.now();
    await session.waitFor(`Boolean(document.querySelector('[aria-label="返修审核"]')) && ![...document.querySelectorAll('[role="status"]')].some((node) => node.textContent.includes('正在读取历史'))`, 60_000);
    result.history = { firstBatchMs: performance.now() - historyStarted, visible: await session.evaluate(`document.querySelectorAll('[aria-label="返修审核"] article').length`), evidence: await evidence() };
  }
  result.rendererMetrics = await session.send('Performance.getMetrics');
} catch (error) {
  result.error = { name: error.name, message: error.message, stack: error.stack };
} finally {
  await closeGallery().catch(() => {});
  await selectProject(restoreLabel).catch(() => {});
  session.close();
}
console.log(JSON.stringify(result, null, 2));
