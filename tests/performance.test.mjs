import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { filterAssets, paginateAssets } from '../src/ui/services/list-model.mjs';
import { buildGalleryVersionPage } from '../src/server/gallery/list-contracts.mjs';
import { mapWithConcurrency } from '../src/server/gallery/async-pool.mjs';
import { summarizeRevisionBatches } from '../src/server/gallery/revision-supervisor-state.mjs';

const CATEGORIES = ['角色', '生物', '群演', '场景', '道具'];
const STYLES = ['二次元', 'CG', '真人'];
const makeAssets = (count) => Array.from({ length: count }, (_, index) => ({
  id: `asset-${String(index + 1).padStart(5, '0')}`,
  name: index % 13 === 0 ? `雨夜站台 ${index + 1}` : `资产 ${index + 1}`,
  category: CATEGORIES[index % CATEGORIES.length],
  style: STYLES[index % STYLES.length]
}));

test('prompt classification indexes base queue keys before final coverage validation', async () => {
  const source = await readFile('src/server/prompt-branch-classification.mjs', 'utf8');
  assert.match(source, /const baseItemKeys = new Set\(base\.items\.map/u);
  assert.match(source, /finalQueue\.items\.filter\(\(item\) => baseItemKeys\.has\(item\?\.key\)\)/u);
  assert.doesNotMatch(source, /finalQueue\.items\.filter\([\s\S]{0,160}base\.items\.some/u);
});

test('10k filtering remains bounded and the UI page never exceeds 100 rows', () => {
  const assets = makeAssets(10000);
  const timings = [];

  for (let index = 0; index < 25; index += 1) {
    const started = performance.now();
    const filtered = filterAssets(assets, {
      category: index % 3 === 0 ? '道具' : '全部',
      style: index % 4 === 0 ? '二次元' : 'all',
      query: index % 2 === 0 ? '000' : '雨夜站台'
    });
    const page = paginateAssets(filtered, index % 5, 100);
    timings.push(performance.now() - started);
    assert.ok(page.length <= 100);
  }

  timings.sort((left, right) => left - right);
  const p95 = timings[Math.ceil(timings.length * 0.95) - 1];
  assert.ok(p95 < 250, `10k filter/paginate p95 was ${p95.toFixed(1)}ms`);
});

test('pagination clamps unsafe inputs without duplicating data', () => {
  const assets = makeAssets(250);
  assert.deepEqual(paginateAssets(assets, -4, 100), assets.slice(0, 100));
  assert.deepEqual(paginateAssets(assets, 2, 100), assets.slice(200, 250));
});

test('gallery I/O pool preserves order while enforcing its concurrency ceiling', async () => {
  let active = 0;
  let maximumActive = 0;
  const values = Array.from({ length: 32 }, (_, index) => index);
  const mapped = await mapWithConcurrency(values, 4, async (value) => {
    active += 1;
    maximumActive = Math.max(maximumActive, active);
    await new Promise((resolve) => setImmediate(resolve));
    active -= 1;
    return value * 2;
  });
  assert.deepEqual(mapped, values.map((value) => value * 2));
  assert.equal(maximumActive, 4);
});

test('10k immutable gallery versions build once and reuse their projected summaries', () => {
  const receipts = Array.from({ length: 10_000 }, (_, index) => {
    const digest = index.toString(16).padStart(64, '0');
    return {
      imageId: `img-${digest}`,
      assetKey: 'characters:CHAR-001',
      assetId: 'CHAR-001',
      assetName: '大版本角色',
      assetType: 'characters',
      parentImageId: index ? `img-${(index - 1).toString(16).padStart(64, '0')}` : null,
      outputPurpose: 'primary',
      derivation: null,
      backend: 'builtin',
      promptSource: 'exact',
      promptAvailable: false,
      storedStatus: index ? 'pending' : 'current',
      source: { width: 1024, height: 1536 },
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
      integrityStatus: 'available',
      lineageStatus: index ? 'ok' : 'root'
    };
  });
  const index = {
    receipts,
    currentByAsset: { 'characters:CHAR-001': receipts[0].imageId },
    approvedImageIds: receipts.slice(1, 5_001).map((receipt) => receipt.imageId)
  };
  const started = performance.now();
  const page = buildGalleryVersionPage({
    projectId: 'project-performance',
    index,
    assetId: 'CHAR-001',
    page: { limit: 50, offset: 0 }
  });
  const elapsed = performance.now() - started;
  assert.equal(page.versions.length, 50);
  assert.equal(page.page.total, 10_000);
  assert.equal(page.asset.versionCount, 10_000);
  assert.equal(page.asset.pendingReviewCount, 4_999);
  assert.ok(elapsed < 250, `10k version page took ${elapsed.toFixed(1)}ms`);

  const repeatedTimings = [];
  for (let offset = 50; offset <= 1_250; offset += 50) {
    const repeatedStarted = performance.now();
    const repeated = buildGalleryVersionPage({
      projectId: 'project-performance',
      index,
      assetId: 'CHAR-001',
      page: { limit: 50, offset },
      expectedGeneration: page.generation
    });
    repeatedTimings.push(performance.now() - repeatedStarted);
    assert.equal(repeated.versions.length, 50);
    assert.equal(repeated.asset.pendingReviewCount, 4_999);
  }
  repeatedTimings.sort((left, right) => left - right);
  const p95 = repeatedTimings[Math.ceil(repeatedTimings.length * 0.95) - 1];
  assert.ok(p95 < 25, `cached 10k version page p95 was ${p95.toFixed(1)}ms`);
});

test('10k revision items summarize in one bounded linear pass', () => {
  const batchId = `rev-batch-${'a'.repeat(32)}`;
  const items = Array.from({ length: 10_000 }, (_, index) => ({
    batchId,
    imageId: `img-${index.toString(16).padStart(64, '0')}`,
    inputFingerprint: index.toString(16).padStart(64, '0'),
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 0, index)).toISOString(),
    operation: 'image_revision'
  }));
  const timings = [];
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const started = performance.now();
    const summary = summarizeRevisionBatches({ items }, { items: {} });
    timings.push(performance.now() - started);
    assert.equal(summary.groups.length, 1);
    assert.equal(summary.groups[0].counts.pending, items.length);
    assert.equal(summary.groups[0].createdAt, items[0].createdAt);
  }
  timings.sort((left, right) => left - right);
  const p95 = timings[Math.ceil(timings.length * 0.95) - 1];
  assert.ok(p95 < 250, `10k revision summary p95 was ${p95.toFixed(1)}ms`);
});
