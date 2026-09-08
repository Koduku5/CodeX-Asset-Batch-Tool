import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { createHistoricalDerivationFixture as createGalleryRevisionService } from './support/gallery-legacy-derivation-fixture.mjs';
import { createGalleryService } from '../src/server/gallery-service.mjs';
import { makeDerivedImageGroupId } from '../src/server/gallery/service-contracts.mjs';
import { migrateProjectStorageLayout } from '../src/server/project-storage/project-layout-migration.mjs';

const PRIMARY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);
const DERIVED_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
  'base64'
);
const PROJECT_ID = 'gallery-derived-groups';
const ASSET_ID = 'CHAR-001-EP1';
const ASSET_NAME = '赵婉';
const ASSET_KEY = `characters:${ASSET_ID}`;
const PRIMARY_PATH = `输出/资产图/角色/${ASSET_ID}_${ASSET_NAME}.png`;

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const imageId = (seed) => `img-${createHash('sha256').update(seed).digest('hex')}`;

const writeJson = async (target, value) => {
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
};

const writePng = async (root, relativePath, bytes) => {
  const target = join(root, ...relativePath.split('/'));
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, bytes);
  return target;
};

const makeProject = async () => {
  const root = await mkdtemp(join(tmpdir(), 'ka-gallery-derived-groups-'));
  const primaryAbsolute = await writePng(root, PRIMARY_PATH, PRIMARY_PNG);
  await Promise.all([
    writeJson(join(root, 'cache', '出图队列.json'), {
      version: 4,
      items: [{
        key: `角色:${ASSET_ID}`,
        sheetName: '角色',
        assetId: ASSET_ID,
        assetName: ASSET_NAME,
        prompt: '电影感角色设定图',
        outputPath: PRIMARY_PATH,
        inputFingerprint: 'primary-input'
      }]
    }),
    writeJson(join(root, 'cache', '出图进度.json'), {
      version: 3,
      items: {
        [`角色:${ASSET_ID}`]: {
          status: 'completed',
          backend: 'builtin',
          outputPath: PRIMARY_PATH,
          inputFingerprint: 'primary-input',
          updatedAt: '2026-08-30T01:00:00.000Z'
        }
      }
    })
  ]);
  const service = createGalleryService({
    resolveProjectRoot: async () => ({ rootPath: root }),
    clock: () => new Date('2026-08-30T02:00:00.000Z'),
    migrateProjectLayout: migrateProjectStorageLayout
  });
  return { root, primaryAbsolute, service };
};

const derivedReceipt = ({
  parentImageId,
  childImageId,
  outputPath,
  createdAt,
  originKind = 'derivation'
}) => ({
  version: 3,
  kind: 'gallery-image-receipt',
  imageId: childImageId,
  assetKey: ASSET_KEY,
  assetId: ASSET_ID,
  assetName: ASSET_NAME,
  assetType: 'characters',
  parentImageId,
  derivation: {
    presetId: 'character-turnaround',
    presetVersion: 2,
    presetTitle: '角色三视图',
    outputPurpose: 'turnaround'
  },
  backend: 'builtin',
  originKind,
  prompt: '角色三视图生成提示词',
  promptSource: 'exact',
  revisionInstruction: '生成角色三视图',
  storedStatus: 'pending',
  inputFingerprint: sha256(Buffer.from(childImageId)),
  source: {
    path: outputPath,
    size: DERIVED_PNG.length,
    sha256: sha256(DERIVED_PNG),
    width: 1,
    height: 1
  },
  createdAt
});

const registerFirstDerived = async (fixture) => {
  const before = await fixture.service.list({ projectId: PROJECT_ID });
  const primaryImageId = before.assets[0].currentImageId;
  const childImageId = imageId('first-turnaround-version');
  const outputPath = `输出/资产图/返修/角色/${ASSET_ID}/${childImageId}.png`;
  await writePng(fixture.root, outputPath, DERIVED_PNG);
  const registered = await fixture.service.registerReceipt({
    projectId: PROJECT_ID,
    receipt: derivedReceipt({
      parentImageId: primaryImageId,
      childImageId,
      outputPath,
      createdAt: '2026-08-30T02:01:00.000Z'
    })
  });
  return { primaryImageId, childImageId, outputPath, registered };
};

test('first derived result creates an independent purpose group whose first version is current', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const before = await fixture.service.list({ projectId: PROJECT_ID });
  const primaryImageId = before.assets[0].currentImageId;
  const stableOutputBefore = await readFile(fixture.primaryAbsolute);
  const { childImageId, registered } = await registerFirstDerived(fixture);
  const groups = await fixture.service.listImageGroups({
    projectId: PROJECT_ID,
    assetId: ASSET_ID
  });
  const derived = groups.groups.find((group) => group.purpose === 'turnaround');

  assert.match(registered.groupId, /^grp-[a-f0-9]{64}$/u);
  assert.equal(registered.groupId, derived?.groupId);
  assert.equal(registered.currentVersionId, childImageId);
  assert.equal(registered.currentImageId, primaryImageId);
  assert.equal(registered.reviewStatus, 'current');
  assert.equal(groups.groups.length, 2);
  assert.equal(derived?.groupType, 'derived');
  assert.equal(derived?.currentVersionId, childImageId);
  assert.equal(derived?.currentVersion.reviewStatus, 'current');
  assert.equal(derived?.historyVersionCount, 0);
  assert.deepEqual(await readFile(fixture.primaryAbsolute), stableOutputBefore);
  assert.equal(
    (await fixture.service.list({ projectId: PROJECT_ID })).assets[0].currentImageId,
    primaryImageId
  );
});

test('derived-group revision entry binds a replayable request to one existing group', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const { childImageId, registered } = await registerFirstDerived(fixture);
  const revisionService = createGalleryRevisionService({
    galleryService: fixture.service,
    resolveProjectRoot: async () => ({ rootPath: fixture.root }),
    materializeProjectRuntime: async () => {}
  });
  const request = {
    projectId: PROJECT_ID,
    groupId: registered.groupId,
    imageId: childImageId,
    instruction: '修正侧视图手部，其他内容保持不变',
    requestId: 'a'.repeat(32)
  };

  const first = await revisionService.createDerivedGroupRevision(request);
  const replay = await revisionService.createDerivedGroupRevision(request);

  const restartedRevisionService = createGalleryRevisionService({
    galleryService: {
      getRevisionSources: async () => {
        throw new Error('durable replay must not read Gallery sources');
      }
    },
    resolveProjectRoot: async () => ({ rootPath: fixture.root }),
    materializeProjectRuntime: async () => {}
  });
  const restartedReplay = await restartedRevisionService.createDerivedGroupRevision(request);
  const primaryGroup = (await fixture.service.listImageGroups({
    projectId: PROJECT_ID,
    assetId: ASSET_ID
  })).groups.find((group) => group.groupType === 'primary');

  assert.deepEqual(replay, first);
  assert.deepEqual(restartedReplay, first);
  assert.equal(first.groupId, registered.groupId);
  assert.equal(first.purpose, 'turnaround');
  assert.equal(first.sourceImageId, childImageId);
  assert.equal(first.imageIds.length, 1);
  assert.notEqual(first.imageIds[0], childImageId);
  await assert.rejects(
    revisionService.createDerivedGroupRevision({
      ...request,
      imageId: primaryGroup.currentVersionId,
      requestId: 'd'.repeat(32)
    }),
    { code: 'DERIVED_GROUP_SOURCE_MISMATCH' }
  );
  await assert.rejects(
    revisionService.createDerivedGroupRevision({ ...request, groupId: primaryGroup.groupId }),
    { code: 'DERIVED_GROUP_REVISION_REQUEST_CONFLICT' }
  );
});

test('derivation declares its durable target group and accepts any existing source version', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const before = await fixture.service.list({ projectId: PROJECT_ID });
  const primaryImageId = before.assets[0].currentImageId;
  const revisionService = createGalleryRevisionService({
    galleryService: fixture.service,
    resolveProjectRoot: async () => ({ rootPath: fixture.root }),
    materializeProjectRuntime: async () => {}
  });

  const created = await revisionService.createDerivation({
    projectId: PROJECT_ID,
    imageIds: [primaryImageId],
    presetId: 'character-turnaround',
    requestId: 'b'.repeat(32)
  });
  assert.equal(created.version, 3);
  assert.deepEqual(created.targets, [{
    sourceImageId: primaryImageId,
    imageId: created.imageIds[0],
    groupId: created.targets[0].groupId,
    purpose: 'turnaround'
  }]);
  const restartedRevisionService = createGalleryRevisionService({
    galleryService: {
      getRevisionSources: async () => {
        throw new Error('durable derivation replay must not read Gallery sources');
      }
    },
    resolveProjectRoot: async () => ({ rootPath: fixture.root }),
    materializeProjectRuntime: async () => {}
  });
  assert.deepEqual(await restartedRevisionService.createDerivation({
    projectId: PROJECT_ID,
    imageIds: [primaryImageId],
    presetId: 'character-turnaround',
    requestId: 'b'.repeat(32)
  }), created);
  await assert.rejects(
    restartedRevisionService.createDerivation({
      projectId: PROJECT_ID,
      imageIds: [imageId('different-source-target')],
      presetId: 'character-turnaround',
      requestId: 'b'.repeat(32)
    }),
    { code: 'DERIVATION_REQUEST_CONFLICT' }
  );

  const task = JSON.parse(await readFile(join(fixture.root, '.ka/state/image-revisions/队列.json'), 'utf8')).items.find((item) => item.imageId === created.imageIds[0]);
  const firstDerivedPath = task.outputPath;
  await writePng(fixture.root, firstDerivedPath, DERIVED_PNG);
  const registered = await fixture.service.registerReceipt({
    projectId: PROJECT_ID,
    receipt: { ...derivedReceipt({ parentImageId: null, childImageId: created.imageIds[0],
      outputPath: firstDerivedPath, createdAt: '2026-08-30T02:01:00.000Z' }),
      version: 4, imageOwner: task.imageOwner, sourceReference: task.sourceReference }
  });
  assert.equal(registered.groupId, created.targets[0].groupId);

  const fromDerived = await revisionService.createDerivation({
    projectId: PROJECT_ID,
    imageIds: [created.imageIds[0]],
    presetId: 'character-turnaround',
    requestId: 'c'.repeat(32)
  });
  assert.equal(fromDerived.targets[0].sourceImageId, created.imageIds[0]);
  assert.notEqual(fromDerived.targets[0].groupId, registered.groupId);
});

test('bound external derivation persists and replays the effective target group identity', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  await fixture.service.list({ projectId: PROJECT_ID });
  const importId = '1234567890abcdef1234567890abcdef';
  const stagedPath = '.ka/state/gallery/import-staging/bound-source.png';
  await writePng(fixture.root, stagedPath, DERIVED_PNG);
  const imported = await fixture.service.importExternalImage({
    projectId: PROJECT_ID,
    importId,
    sourceName: '绑定外部源图.png',
    normalizedSourcePath: stagedPath,
    target: {
      assetKey: ASSET_KEY,
      assetType: 'characters',
      assetId: ASSET_ID,
      assetName: ASSET_NAME
    }
  });
  const revisionService = createGalleryRevisionService({
    galleryService: fixture.service,
    resolveProjectRoot: async () => ({ rootPath: fixture.root }),
    materializeProjectRuntime: async () => {}
  });
  const request = {
    projectId: PROJECT_ID,
    imageIds: [imported.imageId],
    presetId: 'character-turnaround',
    requestId: 'd'.repeat(32)
  };
  const created = await revisionService.createDerivation(request);
  const queue = JSON.parse(await readFile(
    join(fixture.root, '.ka', 'state', 'image-revisions', '队列.json'),
    'utf8'
  ));

  assert.equal(queue.items[0].assetKey, `external:external-${importId}`);
  assert.equal(created.targets[0].groupId, queue.items[0].imageOwner.productId);
  assert.notEqual(created.targets[0].groupId, makeDerivedImageGroupId(ASSET_KEY, 'turnaround'));
  const replayed = await createGalleryRevisionService({
    galleryService: {
      getRevisionSources: async () => { throw new Error('replay must use durable target identity'); }
    },
    resolveProjectRoot: async () => ({ rootPath: fixture.root }),
    materializeProjectRuntime: async () => {}
  }).createDerivation(request);
  assert.deepEqual(replayed, created);
  const outputPath = `输出/资产图/返修/角色/${ASSET_ID}/${created.imageIds[0]}.png`;
  await writePng(fixture.root, outputPath, DERIVED_PNG);
  const registered = await fixture.service.registerReceipt({
    projectId: PROJECT_ID,
    receipt: { ...derivedReceipt({ parentImageId: null, childImageId: created.imageIds[0],
      outputPath, createdAt: '2026-08-30T02:30:00.000Z' }),
      version: 4, assetId: queue.items[0].assetId, assetKey: queue.items[0].assetKey,
      assetType: queue.items[0].assetType, assetName: queue.items[0].assetName,
      imageOwner: queue.items[0].imageOwner, sourceReference: queue.items[0].sourceReference }
  });
  assert.equal(registered.groupId, created.targets[0].groupId);
  const directChildImageId = imageId('bound-external-direct-child');
  const directChildPath = `输出/资产图/返修/角色/${ASSET_ID}/${directChildImageId}.png`;
  await writePng(fixture.root, directChildPath, DERIVED_PNG);
  await fixture.service.registerReceipt({
    projectId: PROJECT_ID,
    receipt: { ...derivedReceipt({
      parentImageId: created.imageIds[0],
      childImageId: directChildImageId,
      outputPath: directChildPath,
      createdAt: '2026-08-30T01:30:00.000Z',
      originKind: 'revision'
    }), version: 4, assetId: queue.items[0].assetId, assetKey: queue.items[0].assetKey,
      assetType: queue.items[0].assetType, assetName: queue.items[0].assetName,
      imageOwner: queue.items[0].imageOwner, sourceReference: { ...queue.items[0].sourceReference,
        imageId: created.imageIds[0], productId: queue.items[0].imageOwner.productId,
        sha256: sha256(DERIVED_PNG), size: DERIVED_PNG.length } }
  });
  const restartedGallery = createGalleryService({
    resolveProjectRoot: async () => ({ rootPath: fixture.root }),
    clock: () => new Date('2026-08-30T03:00:00.000Z'),
    migrateProjectLayout: migrateProjectStorageLayout
  });
  const groups = await restartedGallery.listImageGroups({
    projectId: PROJECT_ID,
    assetId: ASSET_ID
  });
  const derived = groups.groups.find((group) => group.purpose === 'turnaround');
  assert.equal(derived?.groupId, created.targets[0].groupId);
  assert.equal(derived?.currentVersionId, created.imageIds[0]);
});

test('derived revision advances only its own durable group and rejects a crossed parent group', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const { primaryImageId, childImageId, registered } = await registerFirstDerived(fixture);
  const revisedImageId = imageId('revised-turnaround-version');
  const revisedPath = `输出/资产图/返修/角色/${ASSET_ID}/${revisedImageId}.png`;
  await writePng(fixture.root, revisedPath, DERIVED_PNG);

  const revised = await fixture.service.registerReceipt({
    projectId: PROJECT_ID,
    receipt: derivedReceipt({
      parentImageId: childImageId,
      childImageId: revisedImageId,
      outputPath: revisedPath,
      createdAt: '2026-08-30T01:59:00.000Z',
      originKind: 'revision'
    })
  });
  const detail = await fixture.service.getImageGroup({
    projectId: PROJECT_ID,
    groupId: registered.groupId
  });

  assert.equal(revised.groupId, registered.groupId);
  assert.equal(revised.currentVersionId, revisedImageId);
  assert.equal(revised.currentImageId, primaryImageId);
  assert.equal(revised.reviewStatus, 'current');
  assert.equal(detail.currentVersionId, revisedImageId);
  assert.deepEqual(detail.historyVersions.map((version) => version.imageId), [childImageId]);
  assert.equal(detail.historyVersions[0].reviewStatus, 'history');
  await assert.rejects(
    fixture.service.setCurrent({
      projectId: PROJECT_ID,
      imageId: revisedImageId,
      operationId: 'e'.repeat(32)
    }),
    { code: 'GALLERY_VERSION_NOT_HISTORY' }
  );

  const crossedImageId = imageId('crossed-turnaround-revision');
  const crossedPath = `输出/资产图/返修/角色/${ASSET_ID}/${crossedImageId}.png`;
  await writePng(fixture.root, crossedPath, DERIVED_PNG);
  await assert.rejects(
    fixture.service.registerReceipt({
      projectId: PROJECT_ID,
      receipt: derivedReceipt({
        parentImageId: primaryImageId,
        childImageId: crossedImageId,
        outputPath: crossedPath,
        createdAt: '2026-08-30T02:03:00.000Z',
        originKind: 'revision'
      })
    }),
    { code: 'GALLERY_PARENT_GROUP_MISMATCH' }
  );

  const restarted = createGalleryService({
    resolveProjectRoot: async () => ({ rootPath: fixture.root }),
    clock: () => new Date('2026-08-30T03:00:00.000Z'),
    migrateProjectLayout: migrateProjectStorageLayout
  });
  const recovered = await restarted.getImageGroup({
    projectId: PROJECT_ID,
    groupId: registered.groupId
  });
  assert.equal(recovered.currentVersionId, revisedImageId);
  assert.deepEqual(recovered.historyVersions.map((version) => version.imageId), [childImageId]);
  assert.equal(
    (await restarted.list({ projectId: PROJECT_ID })).assets[0].currentImageId,
    primaryImageId
  );
});

test('concurrent derived publications converge on one current and immutable same-group history', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const { primaryImageId, childImageId, registered } = await registerFirstDerived(fixture);
  const revisions = [
    { id: imageId('concurrent-derived-a'), at: '2026-08-30T03:00:00.000Z' },
    { id: imageId('concurrent-derived-b'), at: '2026-08-30T01:00:00.000Z' }
  ];
  await Promise.all(revisions.map(({ id }) => writePng(
    fixture.root,
    `输出/资产图/返修/角色/${ASSET_ID}/${id}.png`,
    DERIVED_PNG
  )));
  await Promise.all(revisions.map(async ({ id, at }) => {
    const outputPath = `输出/资产图/返修/角色/${ASSET_ID}/${id}.png`;
    const request = {
      projectId: PROJECT_ID,
      receipt: derivedReceipt({
        parentImageId: childImageId,
        childImageId: id,
        outputPath,
        createdAt: at,
        originKind: 'revision'
      })
    };
    const [first, replay] = await Promise.all([
      fixture.service.registerReceipt(request),
      fixture.service.registerReceipt(request)
    ]);
    assert.deepEqual(replay, first);
  }));

  const detail = await fixture.service.getImageGroup({
    projectId: PROJECT_ID,
    groupId: registered.groupId
  });
  assert.equal(detail.currentVersionId, revisions[1].id);
  assert.deepEqual(new Set(detail.historyVersions.map((version) => version.imageId)), new Set([
    childImageId,
    revisions[0].id
  ]));
  assert.equal(detail.historyVersions.every((version) => version.reviewStatus === 'history'), true);
  assert.equal(
    (await fixture.service.list({ projectId: PROJECT_ID })).assets[0].currentImageId,
    primaryImageId
  );
});

test('restart rebuilds a derived current after a receipt-only crash window', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const { primaryImageId, childImageId: priorImageId, registered } = await registerFirstDerived(fixture);
  const childImageId = imageId('receipt-only-crash-window');
  const outputPath = `输出/资产图/返修/角色/${ASSET_ID}/${childImageId}.png`;
  await writePng(fixture.root, outputPath, DERIVED_PNG);
  await writeJson(
    join(fixture.root, '.ka', 'state', 'gallery', 'receipts', `${childImageId}.json`),
    derivedReceipt({
      parentImageId: priorImageId,
      childImageId,
      outputPath,
      createdAt: '2026-08-30T01:00:00.000Z',
      originKind: 'revision'
    })
  );

  const restarted = createGalleryService({
    resolveProjectRoot: async () => ({ rootPath: fixture.root }),
    clock: () => new Date('2026-08-30T03:00:00.000Z'),
    migrateProjectLayout: migrateProjectStorageLayout
  });
  const groups = await restarted.listImageGroups({ projectId: PROJECT_ID, assetId: ASSET_ID });
  const derived = groups.groups.find((group) => group.groupId === registered.groupId);
  assert.equal(derived.currentVersionId, childImageId);
  assert.equal(derived.historyVersionCount, 1);
  assert.equal(
    (await restarted.list({ projectId: PROJECT_ID })).assets[0].currentImageId,
    primaryImageId
  );
});

test('restart recovery never advances a derived group from a crossed-group revision receipt', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const { primaryImageId, childImageId, registered } = await registerFirstDerived(fixture);
  const crossedImageId = imageId('crossed-receipt-only-recovery');
  const outputPath = `输出/资产图/返修/角色/${ASSET_ID}/${crossedImageId}.png`;
  await writePng(fixture.root, outputPath, DERIVED_PNG);
  await writeJson(
    join(fixture.root, '.ka', 'state', 'gallery', 'receipts', `${crossedImageId}.json`),
    derivedReceipt({
      parentImageId: primaryImageId,
      childImageId: crossedImageId,
      outputPath,
      createdAt: '2026-08-30T04:00:00.000Z',
      originKind: 'revision'
    })
  );

  const restarted = createGalleryService({
    resolveProjectRoot: async () => ({ rootPath: fixture.root }),
    clock: () => new Date('2026-08-30T05:00:00.000Z'),
    migrateProjectLayout: migrateProjectStorageLayout
  });
  const detail = await restarted.getImageGroup({
    projectId: PROJECT_ID,
    groupId: registered.groupId
  });
  assert.equal(detail.currentVersionId, childImageId);
  assert.equal(detail.historyVersions.some((version) => version.imageId === crossedImageId), true);
  const storedIndex = JSON.parse(await readFile(
    join(fixture.root, '.ka', 'state', 'gallery', 'index.json'),
    'utf8'
  ));
  assert.equal(storedIndex.receipts.find((receipt) => receipt.imageId === crossedImageId)
    ?.lineageStatus, 'parent_group_mismatch');
});


test('existing turnaround records remain immutable while new repair writes retain their known product', async (t) => {
  const f = await makeProject(); t.after(() => rm(f.root, { recursive: true, force: true }));
  const { childImageId, registered } = await registerFirstDerived(f);
  const originalPath = join(f.root, '.ka/state/gallery/receipts', `${childImageId}.json`);
  const original = await readFile(originalPath);
  const revisedId = imageId('existing-adoption');
  const outputPath = `输出/资产图/返修/角色/${ASSET_ID}/${revisedId}.png`;
  await writePng(f.root, outputPath, DERIVED_PNG);
  await f.service.registerReceipt({ projectId: PROJECT_ID, receipt: derivedReceipt({ parentImageId: childImageId,
    childImageId: revisedId, outputPath, originKind: 'revision', createdAt: '2026-08-30T02:05:00.000Z' }) });
  await f.service.setCurrent({ projectId: PROJECT_ID, imageId: childImageId, operationId: 'f'.repeat(32) });
  assert.equal((await f.service.getImageGroup({ projectId: PROJECT_ID, groupId: registered.groupId })).currentVersionId, childImageId);
  const service = createGalleryRevisionService({ galleryService: f.service, resolveProjectRoot: async () => f.root, materializeProjectRuntime: async () => {} });
  const request = { projectId: PROJECT_ID, imageIds: [revisedId], instruction: '从现有历史继续返修', requestId: '1'.repeat(32) };
  const result = await service.createBatch(request);
  const queue = JSON.parse(await readFile(join(f.root, '.ka/state/image-revisions/队列.json'), 'utf8'));
  assert.equal(queue.items[0].taskVersion, 5);
  assert.equal(queue.items[0].imageOwner.productId, registered.groupId);
  assert.equal(queue.items[0].sourceReference.imageId, revisedId);
  assert.deepEqual(await service.createBatch(request), result);
  assert.deepEqual(await readFile(originalPath), original);
});
