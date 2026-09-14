import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createExternalAssetWorkbookParser } from '../src/server/external-asset-workbook-parser.mjs';

const testDirectory = path.dirname(fileURLToPath(import.meta.url));
const syntheticFixturePath = path.join(
  testDirectory,
  'fixtures',
  'external-assets',
  'synthetic-production-schema-415.xlsx'
);
const SYNTHETIC_FIXTURE_SHA256 = 'fa609fb4f6def73a29267e425eee4b9b3fcbeb761aa6d1f614f9190d1077cb85';

test('external workbook parser prewarms once and serializes parse requests', async () => {
  const messages = [];
  const workerOptions = [];
  let active = 0;
  let maximumActive = 0;
  class FakeWorker extends EventEmitter {
    constructor(_url, options) {
      super();
      workerOptions.push(options);
    }
    postMessage(message) {
      messages.push(message);
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      setTimeout(() => {
        active -= 1;
        this.emit('message', {
          id: message.id,
          ok: true,
          result: message.type === 'warmup' ? { ready: true } : { filename: message.input.filename }
        });
      }, 2);
    }
    async terminate() { this.emit('exit', 0); return 0; }
  }
  const parser = createExternalAssetWorkbookParser({ WorkerClass: FakeWorker });
  const warmups = [parser.prewarm(), parser.prewarm()];
  const parsed = await Promise.all([
    parser.parseWorkbook({ filename: 'one.xlsx' }),
    parser.parseWorkbook({ filename: 'two.xlsx' }),
    ...warmups
  ]);

  assert.deepEqual(messages.map(({ type }) => type), ['warmup', 'parse', 'parse']);
  assert.deepEqual(workerOptions, [{ type: 'module', execArgv: [] }]);
  assert.equal(maximumActive, 1);
  assert.deepEqual(parsed.slice(0, 2), [{ filename: 'one.xlsx' }, { filename: 'two.xlsx' }]);
  await parser.close();
});

test('external workbook parser restores validation errors and restarts after a worker crash', async () => {
  const workers = [];
  class FakeWorker extends EventEmitter {
    constructor() { super(); workers.push(this); }
    postMessage(message) {
      if (message.type === 'warmup') {
        queueMicrotask(() => this.emit('message', { id: message.id, ok: true, result: { ready: true } }));
      } else if (workers.length === 1) {
        queueMicrotask(() => this.emit('error', new Error('worker crashed')));
      } else {
        queueMicrotask(() => this.emit('message', {
          id: message.id,
          ok: false,
          error: {
            name: 'ExternalAssetWorkbookValidationError',
            code: 'EXTERNAL_ASSET_WORKBOOK_INVALID',
            status: 422,
            message: 'invalid workbook',
            errors: [{ sheetName: '角色资产', rowNumber: 3, field: '资产ID', reason: '不能为空' }]
          }
        }));
      }
    }
    async terminate() { this.emit('exit', 0); return 0; }
  }
  const parser = createExternalAssetWorkbookParser({ WorkerClass: FakeWorker });
  await assert.rejects(
    parser.parseWorkbook({ filename: 'crash.xlsx' }),
    (error) => error.code === 'ARTIFACT_TOOL_UNAVAILABLE'
  );
  await assert.rejects(
    parser.parseWorkbook({ filename: 'invalid.xlsx' }),
    (error) => error.code === 'EXTERNAL_ASSET_WORKBOOK_INVALID'
      && error.status === 422
      && error.errors[0].rowNumber === 3
  );
  assert.equal(workers.length, 2);
  await parser.close();
});

test('external workbook parser reads the fixed synthetic 415-row production schema without leaking auxiliary columns', {
  timeout: 60_000
}, async (context) => {
  // This deterministic stress fixture proves schema, count and auxiliary-column
  // handling only. Real 415-row production-workbook acceptance is tracked
  // separately and must not be inferred from this test.
  const workbookBytes = await readFile(syntheticFixturePath);
  const sha256 = createHash('sha256').update(workbookBytes).digest('hex');
  assert.equal(sha256, SYNTHETIC_FIXTURE_SHA256);

  const parser = createExternalAssetWorkbookParser();
  context.after(() => parser.close());
  const registration = await parser.parseWorkbook({
    filePath: syntheticFixturePath,
    filename: 'synthetic-production-schema-415.xlsx',
    registeredAt: '2026-08-27T00:00:00.000Z'
  });

  assert.equal(registration.version, 1);
  assert.equal(registration.source, 'external-workbook');
  assert.equal(registration.filename, 'synthetic-production-schema-415.xlsx');
  assert.equal(registration.sha256, SYNTHETIC_FIXTURE_SHA256);
  assert.equal(registration.assetCount, 415);
  assert.deepEqual(
    Object.fromEntries(Object.entries(registration.assets).map(([name, records]) => [name, records.length])),
    { '角色': 107, '生物': 7, '群演': 101, '场景': 144, '道具': 56 }
  );

  const records = Object.values(registration.assets).flat();
  assert.equal(new Set(records.map(({ assetId }) => assetId)).size, 415);
  assert.ok(records.every(({ assetId }) => /^(?:CHR|ENV|EXT|CRE|PRP)-\d{3}-S07$/u.test(assetId)));
  assert.deepEqual(registration.assets.角色[0], {
    assetId: 'CHR-001-S07',
    assetName: '袁基【太仆朝会礼服】',
    productionNotes: '四十岁，沉稳克制，深色朝服配玉带，保持全身比例与服饰层次清晰。',
    rowNumber: 6
  });
  assert.deepEqual(registration.assets.角色[1], {
    assetId: 'CHR-002-S07',
    assetName: '袁基【雨夜便服】',
    productionNotes: '角色002的确定性制作说明：正面全身，轮廓清楚，材质与服装细节可辨。',
    rowNumber: 7
  });
  const { importance: propImportance, ...firstProp } = registration.assets.道具[0];
  assert.deepEqual(firstProp, {
    assetId: 'PRP-001-S07',
    assetName: '丈八蛇矛',
    productionNotes: '玄铁长枪，枪缨暗红，金属磨损与锻造纹理可见。',
    rowNumber: 6
  });
  assert.equal(propImportance.status, 'needs_review');
  assert.match(propImportance.reason, /外部表原始等级：A/u);
  assert.ok(records.every((record) => (
    Object.keys(record).every((key) => ['assetId', 'assetName', 'importance', 'productionNotes', 'rowNumber'].includes(key))
  )));
  assert.ok(records.every((record) => (
    !JSON.stringify(record).includes('AUX-')
    && !Object.hasOwn(record, '身份标签')
    && !Object.hasOwn(record, '辅助校验')
  )));
});
