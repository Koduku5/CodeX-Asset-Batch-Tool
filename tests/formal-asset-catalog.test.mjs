import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { FormalAssetCatalog } from '../src/server/formal-asset-catalog.mjs';

const makeCatalogFixture = async (context, options = {}) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-formal-asset-catalog-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const catalogRoot = path.join(root, 'catalog');
  return { catalogRoot, catalog: new FormalAssetCatalog(catalogRoot, options) };
};

const makeCatalog = async (context) => (await makeCatalogFixture(context)).catalog;

const internalCandidate = (assets) => ({ source: 'internal', assets });

const formalAsset = ({
  assetId = 'CHAR-001',
  category = 'characters',
  assetName = '灰雀',
  productionNotes = '短发，深灰风衣，左眉有浅色旧疤。',
  scriptSetting = '雾港调查员，长期以灰雀为代号。',
  appearanceCount = 3,
  sourceOrder = 1
} = {}) => ({
  assetId,
  category,
  assetName,
  productionNotes,
  scriptSetting,
  appearanceCount,
  sourceOrder
});

test('publishes and reads the first complete formal asset publication', async (context) => {
  const catalog = await makeCatalog(context);
  const candidate = internalCandidate([
    formalAsset(),
    formalAsset({
      assetId: 'PROP-004',
      category: 'props',
      assetName: '旧铜怀表',
      productionNotes: '表盖有海燕浮雕，链节氧化。',
      scriptSetting: '灰雀从失踪者房间取得的线索。',
      appearanceCount: 2,
      sourceOrder: 2
    })
  ]);

  assert.equal(await catalog.readCurrent(), null);
  const reference = await catalog.publish(candidate, null, 'publish-first-catalog');

  assert.match(reference.publicationId, /^[0-9a-f-]{36}$/u);
  assert.match(reference.assetsSha256, /^[a-f0-9]{64}$/u);
  const revision = await catalog.readRevision(reference);
  assert.deepEqual(revision.reference, reference);
  assert.deepEqual(revision.assets, candidate.assets);
  assert.deepEqual(await catalog.readCurrent(), revision);
});

test('keeps prior revisions immutable while CURRENT advances from the expected reference', async (context) => {
  const catalog = await makeCatalog(context);
  const firstAsset = formalAsset();
  const firstReference = await catalog.publish(
    internalCandidate([firstAsset]),
    null,
    'publish-first-revision'
  );
  const firstRevision = await catalog.readRevision(firstReference);
  const secondCandidate = internalCandidate([
    formalAsset({
      assetId: 'SCENE-003',
      category: 'scenes',
      assetName: '潮汐档案馆',
      productionNotes: '挑高石厅，水痕停在二层回廊下方。',
      scriptSetting: '雾港旧城区保存航运卷宗的公共建筑。',
      appearanceCount: 4,
      sourceOrder: 1
    })
  ]);

  await assert.rejects(
    catalog.publish(secondCandidate, null, 'publish-with-stale-reference'),
    (error) => error?.code === 'FORMAL_ASSET_CURRENT_MISMATCH'
  );
  assert.deepEqual(await catalog.readCurrent(), firstRevision);

  const secondReference = await catalog.publish(
    secondCandidate,
    firstReference,
    'publish-second-revision'
  );
  assert.deepEqual(await catalog.readRevision(firstReference), firstRevision);
  assert.deepEqual((await catalog.readCurrent()).reference, secondReference);
});

test('accepts duplicate names but rejects invalid formal records without changing CURRENT', async (context) => {
  const catalog = await makeCatalog(context);
  const initialReference = await catalog.publish(
    internalCandidate([formalAsset()]),
    null,
    'publish-validation-baseline'
  );
  const initialRevision = await catalog.readCurrent();
  const rejectedCandidates = [
    {
      candidate: internalCandidate([
        formalAsset(),
        formalAsset({ category: 'props', assetName: '另一视觉资产', sourceOrder: 2 })
      ]),
      code: 'FORMAL_ASSET_DUPLICATE_ID'
    },
    {
      candidate: internalCandidate([
        formalAsset({ assetId: 'LOCATION-001', category: 'locations' })
      ]),
      code: 'FORMAL_ASSET_CATEGORY_INVALID'
    },
    {
      candidate: internalCandidate([
        (({ productionNotes: _omitted, ...incomplete }) => incomplete)(formalAsset())
      ]),
      code: 'FORMAL_ASSET_RECORD_INCOMPLETE'
    }
  ];

  for (const [index, rejected] of rejectedCandidates.entries()) {
    await assert.rejects(
      catalog.publish(rejected.candidate, initialReference, `publish-invalid-${index + 1}`),
      (error) => error?.code === rejected.code
    );
    assert.deepEqual(await catalog.readCurrent(), initialRevision);
  }

  const sameNameCandidate = internalCandidate([
    formalAsset({ assetId: 'CHAR-010', assetName: '无名旅客', sourceOrder: 1 }),
    formalAsset({
      assetId: 'CROWD-021',
      category: 'extras',
      assetName: '无名旅客',
      sourceOrder: 2
    })
  ]);
  const sameNameReference = await catalog.publish(
    sameNameCandidate,
    initialReference,
    'publish-duplicate-names'
  );
  assert.deepEqual((await catalog.readRevision(sameNameReference)).assets, sameNameCandidate.assets);
});

test('recovers a complete publication across its journal and CURRENT crash windows', async (context) => {
  for (const crashPhase of [
    'after_journal_prepared',
    'after_revision_installed',
    'after_current_switched'
  ]) {
    const fixture = await makeCatalogFixture(context, {
      maybeFault: (phase) => {
        if (phase === crashPhase) throw new Error(`injected crash at ${phase}`);
      }
    });
    const candidate = internalCandidate([formalAsset()]);

    await assert.rejects(
      fixture.catalog.publish(candidate, null, `publish-crash-${crashPhase}`),
      new RegExp(`injected crash at ${crashPhase}`, 'u')
    );

    const recoveredCatalog = new FormalAssetCatalog(fixture.catalogRoot);
    const recovered = await recoveredCatalog.readCurrent();
    assert.deepEqual(recovered.assets, candidate.assets);
    assert.deepEqual(await recoveredCatalog.readRevision(recovered.reference), recovered);
  }
});

test('fails closed when persisted revision assets no longer match assetsSha256', async (context) => {
  const { catalog, catalogRoot } = await makeCatalogFixture(context);
  const reference = await catalog.publish(
    internalCandidate([formalAsset()]),
    null,
    'publish-before-corruption'
  );
  const revisionPath = path.join(catalogRoot, 'revisions', `${reference.publicationId}.json`);
  const revision = JSON.parse(await readFile(revisionPath, 'utf8'));
  revision.assets[0].assetName = '被篡改的名称';
  await writeFile(revisionPath, `${JSON.stringify(revision, null, 2)}\n`, 'utf8');

  await assert.rejects(
    catalog.readRevision(reference),
    (error) => error?.code === 'FORMAL_ASSET_REVISION_CORRUPT'
  );
  await assert.rejects(
    catalog.readCurrent(),
    (error) => error?.code === 'FORMAL_ASSET_REVISION_CORRUPT'
  );
});

test('preserves complete extension metadata without narrowing valid formal text', async (context) => {
  const catalog = await makeCatalog(context);
  const asset = {
    ...formalAsset({ assetName: ' 灰雀 ' }),
    evidenceBinding: { candidateIds: ['EP0001-CHAR-C0001'] }
  };

  const reference = await catalog.publish(
    internalCandidate([asset]),
    null,
    'publish-extension-metadata'
  );

  assert.deepEqual((await catalog.readRevision(reference)).assets, [asset]);
});
