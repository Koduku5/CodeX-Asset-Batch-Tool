import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';

import { createExternalAssetWorkbookParser } from '../src/server/external-asset-workbook-parser.mjs';

test('external workbook parser prewarms once and serializes parse requests', async () => {
  const messages = [];
  let active = 0;
  let maximumActive = 0;
  class FakeWorker extends EventEmitter {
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
