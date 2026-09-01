import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';

import { screenplayStoragePaths } from '../engine/scripts/lib/project-storage-layout.mjs';
import { ensureCurrentProjectLayoutV4 } from '../src/server/project-storage/current-project-layout.mjs';
import { createAssetTableQueueService } from '../src/server/asset-table-queue-service.mjs';

const fixedNow = new Date('2026-09-01T03:04:05.000Z');
const workbookRegistration = Object.freeze({
  version: 1,
  source: 'external-workbook',
  filename: '本次出图资产.xlsx',
  sha256: 'a'.repeat(64),
  registeredAt: fixedNow.toISOString(),
  assetCount: 1,
  assets: {
    '角色': [{
      assetId: 'CHAR-001-EP1',
      assetName: '林舟',
      scriptSetting: '青年侦探',
      appearanceCount: 2,
      productionNotes: '雨夜，半身像，冷色侧光',
      rowNumber: 2
    }],
    '生物': [], '群演': [], '场景': [], '道具': []
  }
});

const upload = () => Readable.from([Buffer.from('xlsx-fixture')]);
const readJson = async (target) => JSON.parse(await readFile(target, 'utf8'));
const writeJson = (target, value) => writeFile(target, `${JSON.stringify(value, null, 2)}\n`, 'utf8');

test('asset-table queue action parses once and builds a queue without replacing formal assets or registration', async (context) => {
  const createdRoot = await mkdtemp(join(tmpdir(), 'ka-asset-table-queue-'));
  context.after(() => rm(createdRoot, { recursive: true, force: true }));
  await ensureCurrentProjectLayoutV4(createdRoot);
  const projectRoot = await realpath(createdRoot);
  const storage = screenplayStoragePaths(await realpath(join(projectRoot, 'cache', 'screenplay')));
  const formalBefore = { version: 1, kind: 'formal-assets-current', assets: [] };
  const registrationBefore = {
    version: 1, source: 'external-workbook', filename: '已注册.xlsx',
    sha256: 'b'.repeat(64), registeredAt: '2026-08-01T00:00:00.000Z', assetCount: 9
  };
  await Promise.all([
    writeJson(storage.formalAssets, formalBefore),
    writeJson(storage.externalAssetRegistration, registrationBefore)
  ]);

  let parseCalls = 0;
  const builds = [];
  const service = createAssetTableQueueService({
    resolveProjectRoot: async () => projectRoot,
    materializeProjectRuntime: async () => ({ scriptsRoot: join(projectRoot, 'scripts') }),
    now: () => fixedNow,
    parseWorkbook: async () => {
      parseCalls += 1;
      return workbookRegistration;
    },
    buildQueue: async (input) => { builds.push(structuredClone(input)); }
  });

  const result = await service.buildFromWorkbook({
    projectId: 'project-1', filename: '本次出图资产.xlsx', stream: upload()
  });

  assert.equal(parseCalls, 1);
  assert.equal(builds.length, 1);
  assert.equal(builds[0].projectRoot, projectRoot);
  assert.deepEqual(builds[0].assetTableSource.binding, {
    version: 1,
    source: 'selected-asset-workbook',
    filename: '本次出图资产.xlsx',
    sha256: 'a'.repeat(64),
    importedAt: fixedNow.toISOString(),
    assetCount: 1
  });
  assert.deepEqual(builds[0].assetTableSource.document.assets, [{
    assetId: 'CHAR-001-EP1', category: 'characters', assetName: '林舟',
    appearanceSetting: '青年侦探', appearanceCount: 2, sourceOrder: 1,
    productionNotes: '雨夜，半身像，冷色侧光'
  }]);
  assert.deepEqual(result, {
    projectId: 'project-1',
    queue: { filename: '本次出图资产.xlsx', sha256: 'a'.repeat(64), assetCount: 1 }
  });
  assert.deepEqual(await readJson(storage.formalAssets), formalBefore);
  assert.deepEqual(await readJson(storage.externalAssetRegistration), registrationBefore);
});
