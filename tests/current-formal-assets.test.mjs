import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  createCurrentFormalAssetsDocument,
  formalAssetsDocumentBySheet,
  normalizeExternalRegistrationToFormalAssets,
  validateCurrentFormalAssetsDocument
} from '../engine/scripts/lib/formal-assets-contract.mjs';
import {
  CurrentFormalAssetsError,
  readCurrentFormalAssets,
  withdrawIncompleteCurrentFormalAssets,
  writeCurrentFormalAssets
} from '../src/server/screenplay-pipeline/current-formal-assets.mjs';
import { ensureCurrentProjectLayoutV4 } from '../src/server/project-storage/current-project-layout.mjs';

const internalAssets = () => [
  {
    assetId: 'CHAR-001',
    category: 'characters',
    assetName: '林舟',
    scriptSetting: '',
    appearanceCount: 2,
    sourceOrder: 1
  },
  {
    assetId: 'PROP-001',
    category: 'props',
    assetName: '铜钥匙',
    scriptSetting: '旧铜钥匙，齿纹清楚。',
    appearanceCount: 1,
    sourceOrder: 2
  }
];

test('current formal asset contract contains only production-facing asset rows', () => {
  const document = createCurrentFormalAssetsDocument([
    ...internalAssets(),
    {
      assetId: 'CHR-001-S07',
      category: 'characters',
      assetName: '袁基（常服）',
      scriptSetting: '',
      appearanceCount: null,
      sourceOrder: 3,
      productionNotes: '黑色常服，衣料克制。'
    }
  ]);

  assert.deepEqual(Object.keys(document), ['version', 'kind', 'assets']);
  assert.equal(validateCurrentFormalAssetsDocument(document), true);
  assert.deepEqual(
    formalAssetsDocumentBySheet(document).get('角色').map(({ assetId }) => assetId),
    ['CHAR-001', 'CHR-001-S07']
  );
  assert.throws(
    () => validateCurrentFormalAssetsDocument({ ...document, publicationId: 'forbidden' }),
    /正式资产/u
  );
  assert.throws(
    () => validateCurrentFormalAssetsDocument({ ...document, occurrenceFacts: [] }),
    /正式资产/u
  );
  assert.throws(
    () => createCurrentFormalAssetsDocument([
      { ...internalAssets()[0], appearanceCount: 0 }
    ]),
    /appearanceCount/u
  );
});

test('external registration normalizes once into the same current formal asset fields', () => {
  const document = normalizeExternalRegistrationToFormalAssets({
    version: 1,
    source: 'external-workbook',
    filename: '导演资产表.xlsx',
    sha256: 'a'.repeat(64),
    registeredAt: '2026-08-31T00:00:00.000Z',
    assetCount: 2,
    assets: {
      角色: [{
        assetId: 'CHR-001-S07', assetName: '袁基（常服）', productionNotes: '玄色常服。',
        scriptSetting: '汉末士族常服。', rowNumber: 6
      }],
      生物: [],
      群演: [],
      场景: [],
      道具: [{
        assetId: 'PRP-001-S07', assetName: '玉玺', productionNotes: '白玉方玺。',
        appearanceCount: 3, rowNumber: 6
      }]
    }
  });

  assert.deepEqual(document.assets, [
    {
      assetId: 'CHR-001-S07', category: 'characters', assetName: '袁基（常服）',
      scriptSetting: '汉末士族常服。', appearanceCount: null, sourceOrder: 1,
      productionNotes: '玄色常服。'
    },
    {
      assetId: 'PRP-001-S07', category: 'props', assetName: '玉玺',
      scriptSetting: '', appearanceCount: 3, sourceOrder: 2,
      productionNotes: '白玉方玺。'
    }
  ]);
});

test('current formal asset store provides create-only, CAS update and operation replay', async (context) => {
  const projectRoot = await mkdtemp(join(tmpdir(), 'ka-current-formal-assets-'));
  context.after(() => rm(projectRoot, { recursive: true, force: true }));
  await ensureCurrentProjectLayoutV4(projectRoot);

  assert.equal(await readCurrentFormalAssets(projectRoot), null);
  const created = await writeCurrentFormalAssets(projectRoot, {
    expectedSha256: null,
    operationId: 'seal-formal-assets',
    assets: internalAssets()
  });
  const replayed = await writeCurrentFormalAssets(projectRoot, {
    expectedSha256: null,
    operationId: 'seal-formal-assets',
    assets: internalAssets()
  });
  assert.deepEqual(replayed, created);
  assert.deepEqual(await readCurrentFormalAssets(projectRoot), created);

  const withNotes = created.document.assets.map((asset) => ({
    ...asset,
    productionNotes: `${asset.assetName}的非空制作说明。`
  }));
  const updated = await writeCurrentFormalAssets(projectRoot, {
    expectedSha256: created.sha256,
    operationId: 'write-production-notes',
    assets: withNotes
  });
  assert.notEqual(updated.sha256, created.sha256);
  assert.equal(updated.document.assets.every(({ productionNotes }) => productionNotes.length > 0), true);

  await assert.rejects(
    writeCurrentFormalAssets(projectRoot, {
      expectedSha256: created.sha256,
      operationId: 'stale-update',
      assets: withNotes
    }),
    (error) => error instanceof CurrentFormalAssetsError
      && error.code === 'FORMAL_ASSETS_CURRENT_MISMATCH'
  );

  const persisted = JSON.parse(await readFile(
    join(projectRoot, 'cache', 'screenplay', '正式资产.json'),
    'utf8'
  ));
  assert.deepEqual(persisted, updated.document);
  assert.equal(Object.hasOwn(persisted, 'operationId'), false);
  assert.equal(Object.hasOwn(persisted, 'publicationReference'), false);
});

test('an incomplete current formal document is withdrawn only at its exact CAS hash', async (context) => {
  const projectRoot = await mkdtemp(join(tmpdir(), 'ka-current-formal-withdraw-'));
  context.after(() => rm(projectRoot, { recursive: true, force: true }));
  await ensureCurrentProjectLayoutV4(projectRoot);
  const created = await writeCurrentFormalAssets(projectRoot, {
    expectedSha256: null,
    operationId: 'create-incomplete-formal-assets',
    assets: internalAssets()
  });

  await assert.rejects(
    withdrawIncompleteCurrentFormalAssets(projectRoot, { expectedSha256: 'f'.repeat(64) }),
    (error) => error instanceof CurrentFormalAssetsError
      && error.code === 'FORMAL_ASSETS_CURRENT_MISMATCH'
  );
  assert.deepEqual(await readCurrentFormalAssets(projectRoot), created);

  await withdrawIncompleteCurrentFormalAssets(projectRoot, {
    expectedSha256: created.sha256
  });
  assert.equal(await readCurrentFormalAssets(projectRoot), null);
});
