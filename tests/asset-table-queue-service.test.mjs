import assert from 'node:assert/strict';
import test from 'node:test';
import { createAssetTableQueueService } from '../src/server/asset-table-queue-service.mjs';

test('retired direct workbook queue service cannot consume uploads or mutate a project', async () => {
  const never = () => { throw new Error('retired writer must not run dependencies'); };
  const service = createAssetTableQueueService({
    resolveProjectRoot: never, materializeProjectRuntime: never,
    parseWorkbook: never, buildQueue: never, now: never
  });
  await assert.rejects(service.buildFromWorkbook({
    projectId: 'project-1', filename: '本次出图资产.xlsx',
    stream: { [Symbol.asyncIterator]: never }
  }), (error) => {
    assert.equal(error.code, 'ASSET_TABLE_QUEUE_RETIRED');
    assert.equal(error.status, 410);
    assert.match(error.message, /监听页面导入外部资产表/u);
    return true;
  });
});
