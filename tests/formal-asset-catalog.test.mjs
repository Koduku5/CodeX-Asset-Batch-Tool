import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { FormalAssetCatalog } from '../src/server/formal-asset-catalog.mjs';

const makeCatalogFixture = async (context, options = {}) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-formal-asset-catalog-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const catalogRoot = path.join(root, 'catalog');
  return { catalogRoot, catalog: new FormalAssetCatalog(catalogRoot, options) };
};

const makeCatalog = async (context) => (await makeCatalogFixture(context)).catalog;

const processFixturePath = fileURLToPath(new URL(
  './fixtures/formal-asset-catalog-process.mjs',
  import.meta.url
));

const waitForChildMessage = (child, expectedType) => new Promise((resolve, reject) => {
  const onMessage = (message) => {
    if (message?.type !== expectedType) return;
    cleanup();
    resolve(message);
  };
  const onExit = (code, signal) => {
    cleanup();
    reject(new Error(`catalog child exited before ${expectedType}: ${code ?? signal}`));
  };
  const cleanup = () => {
    child.off('message', onMessage);
    child.off('exit', onExit);
  };
  child.on('message', onMessage);
  child.on('exit', onExit);
});

const waitForChildExit = (child) => new Promise((resolve, reject) => {
  child.once('error', reject);
  child.once('exit', (code, signal) => resolve({ code, signal }));
});

const startCatalogProcess = (context, input) => {
  const child = fork(processFixturePath, [], {
    env: {
      ...process.env,
      FORMAL_ASSET_CATALOG_PROCESS_INPUT: JSON.stringify(input)
    },
    serialization: 'json',
    stdio: ['ignore', 'pipe', 'pipe', 'ipc']
  });
  context.after(() => child.kill());
  return child;
};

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

test('allows only one process to publish from the same expected CURRENT reference', async (context) => {
  const { catalog, catalogRoot } = await makeCatalogFixture(context);
  const candidates = [
    internalCandidate([formalAsset({ assetName: '进程甲' })]),
    internalCandidate([formalAsset({ assetName: '进程乙' })])
  ];
  const publishers = candidates.map((candidate, index) => startCatalogProcess(context, {
    catalogRoot,
    candidate,
    expectedCurrentRef: null,
    operationId: `process-race-${index + 1}`,
    pauseAt: 'after_journal_prepared'
  }));

  await Promise.all(publishers.map((child) => waitForChildMessage(child, 'ready')));
  const results = publishers.map((child) => waitForChildMessage(child, 'result'));
  publishers.forEach((child) => {
    child.on('message', (message) => {
      if (message?.type === 'paused') child.send({ type: 'continue' });
    });
    child.send({ type: 'start' });
  });
  const outcomes = await Promise.all(results);

  assert.equal(outcomes.filter(({ ok }) => ok).length, 1);
  assert.deepEqual(
    outcomes.filter(({ ok }) => !ok).map(({ error }) => error.code),
    ['FORMAL_ASSET_CURRENT_MISMATCH']
  );
  const winner = outcomes.find(({ ok }) => ok);
  assert.deepEqual((await catalog.readCurrent()).reference, winner.reference);
});

test('replays an operation with its original result without switching CURRENT again', async (context) => {
  const catalog = await makeCatalog(context);
  const firstCandidate = internalCandidate([formalAsset({ assetName: '幂等发布甲' })]);
  const firstReference = await catalog.publish(firstCandidate, null, 'replay-publication');
  const secondReference = await catalog.publish(
    internalCandidate([formalAsset({ assetName: '后续发布乙' })]),
    firstReference,
    'later-publication'
  );

  const replayedReference = await catalog.publish(firstCandidate, null, 'replay-publication');

  assert.deepEqual(replayedReference, firstReference);
  assert.deepEqual((await catalog.readCurrent()).reference, secondReference);
  assert.deepEqual(
    (await catalog.readRevision(replayedReference)).assets,
    firstCandidate.assets
  );
});

test('rejects reuse of an operation ID for a different publication candidate', async (context) => {
  const catalog = await makeCatalog(context);
  const reference = await catalog.publish(
    internalCandidate([formalAsset({ assetName: '原始候选' })]),
    null,
    'candidate-binding'
  );

  await assert.rejects(
    catalog.publish(
      internalCandidate([formalAsset({ assetName: '冲突候选' })]),
      reference,
      'candidate-binding'
    ),
    (error) => error?.code === 'FORMAL_ASSET_OPERATION_CONFLICT'
  );
  assert.deepEqual((await catalog.readCurrent()).reference, reference);
});

test('concurrent reader processes only observe a complete publication during publish', async (context) => {
  const { catalog, catalogRoot } = await makeCatalogFixture(context);
  const oldReference = await catalog.publish(
    internalCandidate([formalAsset({ assetName: '并发读取旧目录' })]),
    null,
    'reader-baseline'
  );
  const newCandidate = internalCandidate([
    formalAsset({ assetName: '并发读取新角色' }),
    formalAsset({
      assetId: 'PROP-009',
      category: 'props',
      assetName: '并发读取新道具',
      sourceOrder: 2
    })
  ]);
  const publisher = startCatalogProcess(context, {
    catalogRoot,
    candidate: newCandidate,
    expectedCurrentRef: oldReference,
    operationId: 'reader-race-publication',
    pauseAt: 'after_revision_installed'
  });
  await waitForChildMessage(publisher, 'ready');
  publisher.send({ type: 'start' });
  await waitForChildMessage(publisher, 'paused');

  const readers = Array.from({ length: 3 }, () => startCatalogProcess(context, {
    mode: 'read',
    catalogRoot,
    iterations: 12
  }));
  await Promise.all(readers.map((child) => waitForChildMessage(child, 'ready')));
  const readerResults = readers.map((child) => waitForChildMessage(child, 'result'));
  readers.forEach((child) => child.send({ type: 'start' }));
  await Promise.all(readers.map((child) => waitForChildMessage(child, 'reading')));

  const publisherResult = waitForChildMessage(publisher, 'result');
  publisher.send({ type: 'continue' });
  const published = await publisherResult;
  const observed = (await Promise.all(readerResults)).flatMap(({ revisions }) => revisions);

  assert.equal(published.ok, true, JSON.stringify(published.error));
  assert.equal(observed.length, 36);
  for (const revision of observed) {
    assert.deepEqual(revision.reference, published.reference);
    assert.deepEqual(revision.assets, newCandidate.assets);
  }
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
    'before_current_switched',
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

test('keeps the old complete revision after a crash that only persisted staging', async (context) => {
  const fixture = await makeCatalogFixture(context);
  const oldCandidate = internalCandidate([formalAsset({ assetName: '旧完整目录' })]);
  const oldReference = await fixture.catalog.publish(
    oldCandidate,
    null,
    'staging-crash-baseline'
  );
  const newCandidate = internalCandidate([formalAsset({ assetName: '新完整目录' })]);
  const faultingCatalog = new FormalAssetCatalog(fixture.catalogRoot, {
    maybeFault: (phase) => {
      if (phase === 'after_staging_persisted') {
        throw new Error('injected crash after staging persisted');
      }
    }
  });

  await assert.rejects(
    faultingCatalog.publish(newCandidate, oldReference, 'staging-crash-publication'),
    /injected crash after staging persisted/u
  );

  const recoveredCatalog = new FormalAssetCatalog(fixture.catalogRoot);
  assert.deepEqual((await recoveredCatalog.readCurrent()).assets, oldCandidate.assets);
  const replayed = await recoveredCatalog.publish(
    newCandidate,
    oldReference,
    'staging-crash-publication'
  );
  assert.deepEqual((await recoveredCatalog.readCurrent()).reference, replayed);
  assert.deepEqual((await recoveredCatalog.readRevision(replayed)).assets, newCandidate.assets);
});

test('a new process recovers every publication boundary after the publisher exits', async (context) => {
  for (const exitAt of [
    'after_staging_persisted',
    'after_journal_prepared',
    'after_revision_installed',
    'before_current_switched',
    'after_current_switched'
  ]) {
    const fixture = await makeCatalogFixture(context);
    const oldCandidate = internalCandidate([formalAsset({ assetName: `旧目录-${exitAt}` })]);
    const oldReference = await fixture.catalog.publish(
      oldCandidate,
      null,
      `process-exit-baseline-${exitAt}`
    );
    const newCandidate = internalCandidate([formalAsset({ assetName: `新目录-${exitAt}` })]);
    const operationId = `process-exit-publication-${exitAt}`;
    const publisher = startCatalogProcess(context, {
      catalogRoot: fixture.catalogRoot,
      candidate: newCandidate,
      expectedCurrentRef: oldReference,
      operationId,
      exitAt
    });

    await waitForChildMessage(publisher, 'ready');
    const exited = waitForChildExit(publisher);
    publisher.send({ type: 'start' });
    assert.deepEqual(await exited, { code: 86, signal: null });

    const recoveredCatalog = new FormalAssetCatalog(fixture.catalogRoot);
    const recovered = await recoveredCatalog.readCurrent();
    const expectedAssets = exitAt === 'after_staging_persisted'
      ? oldCandidate.assets
      : newCandidate.assets;
    assert.deepEqual(recovered.assets, expectedAssets);
    assert.deepEqual(await recoveredCatalog.readRevision(recovered.reference), recovered);

    const replayed = await recoveredCatalog.publish(newCandidate, oldReference, operationId);
    assert.deepEqual((await recoveredCatalog.readCurrent()).assets, newCandidate.assets);
    assert.deepEqual(await recoveredCatalog.readRevision(replayed), await recoveredCatalog.readCurrent());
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
