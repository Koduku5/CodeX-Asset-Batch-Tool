import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  access, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { createGalleryService } from '../src/server/gallery-service.mjs';
import { loadReceipts } from '../src/server/gallery/gallery-index.mjs';
import { fileIdentity } from '../src/server/gallery/publication-identity.mjs';

const PRIMARY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);
const OTHER_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
  'base64'
);
const PROJECT_ID = 'gallery-trash-identity-regressions';
const ASSET_ID = 'CHAR-001-EP1';
const ASSET_NAME = '赵婉';
const ASSET_KEY = `characters:${ASSET_ID}`;
const PRIMARY_PATH = `输出/资产图/角色/${ASSET_ID}_${ASSET_NAME}.png`;
const STATE_ROOT = ['.ka', 'state', 'gallery'];

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const imageId = (seed) => `img-${sha256(Buffer.from(seed))}`;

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

const makeProject = async ({ lifecycleFault } = {}) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-gallery-trash-identity-'));
  const primaryAbsolute = await writePng(root, PRIMARY_PATH, PRIMARY_PNG);
  await Promise.all([
    writeJson(join(root, 'cache', '出图队列.json'), {
      version: 4,
      items: [{
        key: `角色:${ASSET_ID}`,
        sheetName: '角色',
        assetId: ASSET_ID,
        assetName: ASSET_NAME,
        prompt: '普通主图',
        outputPath: PRIMARY_PATH,
        inputFingerprint: 'trash-identity-primary'
      }]
    }),
    writeJson(join(root, 'cache', '出图进度.json'), {
      version: 3,
      items: {
        [`角色:${ASSET_ID}`]: {
          status: 'completed',
          backend: 'builtin',
          outputPath: PRIMARY_PATH,
          inputFingerprint: 'trash-identity-primary',
          updatedAt: '2026-08-30T01:00:00.000Z'
        }
      }
    })
  ]);
  const createService = (extra = {}) => createGalleryService({
    resolveProjectRoot: async () => ({ rootPath: root }),
    clock: () => new Date('2026-08-30T02:00:00.000Z'),
    dependencies: { ...(lifecycleFault ? { lifecycleFault } : {}), ...extra }
  });
  return { root, primaryAbsolute, service: createService(), createService };
};

const readJson = async (target) => JSON.parse(await readFile(target, 'utf8'));
const galleryPath = (fixture, ...parts) => join(fixture.root, ...STATE_ROOT, ...parts);
const receiptPath = (fixture, id) => galleryPath(fixture, 'receipts', `${id}.json`);

const initialIdentity = async (fixture) => {
  const gallery = await fixture.service.list({ projectId: PROJECT_ID, refresh: true });
  const rootImageId = gallery.assets[0].currentImageId;
  const groups = await fixture.service.listImageGroups({
    projectId: PROJECT_ID,
    assetId: ASSET_ID
  });
  return {
    rootImageId,
    primaryGroupId: groups.groups.find((group) => group.groupType === 'primary').groupId
  };
};

const primaryRevisionRequest = ({ parentImageId, childImageId, outputPath, bytes = OTHER_PNG }) => ({
  version: 1,
  imageId: childImageId,
  assetKey: ASSET_KEY,
  assetId: ASSET_ID,
  assetName: ASSET_NAME,
  assetType: 'characters',
  parentImageId,
  backend: 'builtin',
  status: 'pending_review',
  outputPath,
  usedPrompt: '主图返修',
  promptSource: 'exact',
  revisionInstruction: '修正主图',
  inputFingerprint: sha256(Buffer.from(childImageId)),
  sourceFile: {
    path: PRIMARY_PATH,
    sha256: sha256(PRIMARY_PNG),
    size: PRIMARY_PNG.length
  },
  file: { sha256: sha256(bytes), size: bytes.length, width: 1, height: 1 },
  createdAt: '2026-08-30T02:01:00.000Z'
});

const registerOrdinaryPrimary = async (fixture, {
  assetId, assetName, bytes = OTHER_PNG, seed = assetId, importHistoricalFirst = false
}) => {
  const outputPath = `输出/资产图/角色/${assetId}_${assetName}.png`;
  await writePng(fixture.root, outputPath, bytes);
  if (importHistoricalFirst) await fixture.service.list({ projectId: PROJECT_ID, refresh: true });
  const id = imageId(seed);
  const registered = await fixture.service.registerReceipt({
    projectId: PROJECT_ID,
    receipt: {
      version: 1,
      imageId: id,
      assetKey: `characters:${assetId}`,
      assetId,
      assetName,
      assetType: 'characters',
      parentImageId: null,
      backend: 'builtin',
      status: 'current',
      outputPath,
      usedPrompt: '普通出图',
      promptSource: 'exact',
      revisionInstruction: '',
      inputFingerprint: sha256(Buffer.from(id)),
      file: { sha256: sha256(bytes), size: bytes.length, width: 1, height: 1 },
      createdAt: '2026-08-30T02:05:00.000Z'
    }
  });
  return { imageId: id, outputPath, registered };
};

const findStoredReceipts = async (fixture) => {
  const directory = galleryPath(fixture, 'receipts');
  return Promise.all((await readdir(directory))
    .filter((name) => name.endsWith('.json'))
    .map((name) => readJson(join(directory, name))));
};

test('Windows casing aliases never let history deletion or purge remove a live source',
  { skip: process.platform !== 'win32' }, async (t) => {
    await t.test('primary history delete preserves the current stable output', async (context) => {
      const fixture = await makeProject();
      context.after(() => rm(fixture.root, { recursive: true, force: true }));
      const { rootImageId } = await initialIdentity(fixture);
      const childImageId = imageId('primary-case-only-history');
      const casingAlias = PRIMARY_PATH.toLowerCase();
      await fixture.service.registerReceipt({
        projectId: PROJECT_ID,
        receipt: primaryRevisionRequest({
          parentImageId: rootImageId,
          childImageId,
          outputPath: casingAlias,
          bytes: PRIMARY_PNG
        })
      });

      await fixture.service.deleteImages({
        projectId: PROJECT_ID,
        imageId: childImageId,
        scope: 'branch'
      });

      assert.deepEqual(await readFile(fixture.primaryAbsolute), PRIMARY_PNG);
      assert.equal((await fixture.createService().list({ projectId: PROJECT_ID, refresh: true }))
        .assets[0].currentImageId, rootImageId);
    });

    await t.test('derived history purge preserves the casing-aliased live current source',
      async (context) => {
        const fixture = await makeProject();
        context.after(() => rm(fixture.root, { recursive: true, force: true }));
        const { rootImageId } = await initialIdentity(fixture);
        const firstImageId = imageId('derived-case-history');
        const secondImageId = imageId('derived-case-current');
        const firstPath = `输出/资产图/返修/角色/${ASSET_ID}/Case-Alias.png`;
        const secondPath = firstPath.toLowerCase();
        await writePng(fixture.root, firstPath, OTHER_PNG);
        const makeDerived = (id, sourcePath, createdAt) => ({
          version: 3,
          kind: 'gallery-image-receipt',
          imageId: id,
          assetKey: ASSET_KEY,
          assetId: ASSET_ID,
          assetName: ASSET_NAME,
          assetType: 'characters',
          parentImageId: rootImageId,
          derivation: {
            presetId: 'character-turnaround',
            presetVersion: 2,
            presetTitle: '角色三视图',
            outputPurpose: 'turnaround'
          },
          backend: 'builtin',
          originKind: 'derivation',
          prompt: '角色三视图',
          promptSource: 'exact',
          revisionInstruction: '',
          storedStatus: 'pending',
          inputFingerprint: sha256(Buffer.from(id)),
          source: {
            path: sourcePath,
            sha256: sha256(OTHER_PNG),
            size: OTHER_PNG.length,
            width: 1,
            height: 1
          },
          createdAt
        });
        const first = await fixture.service.registerReceipt({
          projectId: PROJECT_ID,
          receipt: makeDerived(firstImageId, firstPath, '2026-08-30T02:01:00.000Z')
        });
        await fixture.service.registerReceipt({
          projectId: PROJECT_ID,
          receipt: makeDerived(secondImageId, secondPath, '2026-08-30T02:02:00.000Z')
        });
        const currentState = await readJson(galleryPath(fixture, 'current.json'));
        const firstReceipt = await readJson(receiptPath(fixture, firstImageId));
        const firstBlobAbsolute = join(fixture.root, ...firstReceipt.blobPath.split('/'));
        await writeJson(galleryPath(fixture, 'trash-state.v1.json'), {
          version: 1,
          updatedAt: '2026-08-30T02:03:00.000Z',
          entries: [{
            deletionId: `gallery-delete-${'a'.repeat(32)}`,
            scope: 'branch',
            imageIds: [firstImageId],
            assetKey: ASSET_KEY,
            assetId: ASSET_ID,
            assetName: ASSET_NAME,
            assetType: 'characters',
            previousCurrentImageId: rootImageId,
            previousCurrentByGroup: { [first.groupId]: secondImageId },
            versions: [{
              imageId: firstImageId,
              versionId: firstImageId,
              assetKey: ASSET_KEY,
              groupId: first.groupId,
              purpose: 'turnaround',
              parentImageId: rootImageId,
              sourceImageId: rootImageId,
              wasCurrent: false,
              sourceIdentity: currentState.sourceIdentityByImageId[firstImageId]
            }],
            purgeOwnershipByImageId: {
              [firstImageId]: {
                receiptIdentity: fileIdentity(await lstat(
                  receiptPath(fixture, firstImageId), { bigint: true }
                )),
                blobPath: firstReceipt.blobPath,
                blobIdentity: fileIdentity(await lstat(firstBlobAbsolute, { bigint: true }))
              }
            },
            outputByGroup: {},
            outputOwnershipByGroup: {},
            deletedAt: '2026-08-30T02:03:00.000Z',
            purgeAt: '2026-09-06T02:03:00.000Z'
          }]
        });
        assert.equal(firstReceipt.source.path, firstPath);

        await fixture.createService().permanentlyDeleteTrash({
          projectId: PROJECT_ID,
          deletionId: `gallery-delete-${'a'.repeat(32)}`
        });

        assert.deepEqual(await readFile(join(fixture.root, ...secondPath.split('/'))), OTHER_PNG);
        const group = await fixture.createService().getImageGroup({
          projectId: PROJECT_ID,
          groupId: first.groupId
        });
        assert.equal(group.currentVersionId, secondImageId);
      });
  });

test('legacy trash without version or output maps suppresses its original delivery origin', async (t) => {
  for (const state of ['same', 'different', 'invalid', 'missing']) {
    await t.test(state, async (context) => {
      const fixture = await makeProject();
      context.after(() => rm(fixture.root, { recursive: true, force: true }));
      const { rootImageId } = await initialIdentity(fixture);
      const deleted = await fixture.service.deleteImages({
        projectId: PROJECT_ID,
        imageId: rootImageId,
        scope: 'asset'
      });
      const trashPath = galleryPath(fixture, 'trash-state.v1.json');
      const trash = await readJson(trashPath);
      delete trash.entries[0].versions;
      delete trash.entries[0].outputByGroup;
      delete trash.entries[0].outputOwnershipByGroup;
      await writeJson(trashPath, trash);
      if (state === 'same') await writePng(fixture.root, PRIMARY_PATH, PRIMARY_PNG);
      if (state === 'different') await writePng(fixture.root, PRIMARY_PATH, OTHER_PNG);
      if (state === 'invalid') await writePng(fixture.root, PRIMARY_PATH, Buffer.from('not png'));

      const restarted = fixture.createService();
      const gallery = await restarted.list({
        projectId: PROJECT_ID,
        refresh: true,
        limit: 100,
        offset: 0
      });
      assert.equal(gallery.assets.some((asset) => asset.assetId === ASSET_ID), false);
      const [entry] = (await restarted.listTrash({ projectId: PROJECT_ID })).entries;
      assert.equal(entry.deletionId, deleted.deletionId);
      assert.equal(entry.canRestore, false);

      const replay = await fixture.createService().list({
        projectId: PROJECT_ID,
        refresh: true,
        limit: 100,
        offset: 0
      });
      assert.equal(replay.assets.some((asset) => asset.assetId === ASSET_ID), false);
    });
  }
});

test('permanent purge removes only exact covered aliases and preserves referenced blobs', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  await initialIdentity(fixture);
  const formal = await registerOrdinaryPrimary(fixture, {
    assetId: 'CHAR-003-EP1', assetName: '回收别名', seed: 'formal-covered-alias', importHistoricalFirst: true
  });
  const keeper = await registerOrdinaryPrimary(fixture, {
    assetId: 'CHAR-004-EP1', assetName: '共享存储', seed: 'keeper-shared-blob'
  });
  const stored = await findStoredReceipts(fixture);
  const alias = stored.find((receipt) => (
    receipt.originKind === 'historical_import'
    && receipt.source.path === formal.outputPath
    && receipt.imageId !== formal.imageId
  ));
  assert.ok(alias);
  const formalReceipt = await readJson(receiptPath(fixture, formal.imageId));
  const keeperReceipt = await readJson(receiptPath(fixture, keeper.imageId));
  assert.equal(formalReceipt.blobPath, keeperReceipt.blobPath);

  const deleted = await fixture.service.deleteImages({
    projectId: PROJECT_ID,
    imageId: formal.imageId,
    scope: 'asset'
  });
  await writePng(fixture.root, formal.outputPath, PRIMARY_PNG);
  const replacementId = imageId('replacement-owner-after-alias-trash');
  await fixture.service.registerReceipt({
    projectId: PROJECT_ID,
    receipt: {
      version: 1,
      imageId: replacementId,
      assetKey: 'characters:CHAR-005-EP1',
      assetId: 'CHAR-005-EP1',
      assetName: '新主人',
      assetType: 'characters',
      parentImageId: null,
      backend: 'builtin',
      status: 'current',
      outputPath: formal.outputPath,
      usedPrompt: '复用已释放输出路径',
      promptSource: 'exact',
      revisionInstruction: '',
      inputFingerprint: sha256(Buffer.from(replacementId)),
      file: {
        sha256: sha256(PRIMARY_PNG),
        size: PRIMARY_PNG.length,
        width: 1,
        height: 1
      },
      createdAt: '2026-08-30T02:06:00.000Z'
    }
  });
  await assert.rejects(fixture.service.restoreTrash({
    projectId: PROJECT_ID,
    deletionId: deleted.deletionId
  }), { code: 'GALLERY_OUTPUT_PATH_CONFLICT' });
  await fixture.service.permanentlyDeleteTrash({
    projectId: PROJECT_ID,
    deletionId: deleted.deletionId
  });

  await assert.rejects(access(receiptPath(fixture, alias.imageId)), { code: 'ENOENT' });
  await access(join(fixture.root, ...keeperReceipt.blobPath.split('/')));
  for (const service of [fixture.service, fixture.createService()]) {
    const gallery = await service.list({
      projectId: PROJECT_ID,
      refresh: true,
      limit: 100,
      offset: 0
    });
    assert.equal(gallery.assets.flatMap((asset) => asset.versions)
      .some((version) => [formal.imageId, alias.imageId].includes(version.imageId)), false);
    assert.equal(gallery.assets.some((asset) => asset.currentImageId === keeper.imageId), true);
    assert.equal(gallery.assets.some((asset) => asset.currentImageId === replacementId), true);
  }
  assert.deepEqual(await readFile(join(fixture.root, ...formal.outputPath.split('/'))), PRIMARY_PNG);
});

test('permanent purge replays every receipt blob and trash commit crash window', async (t) => {
  const stages = [
    'after_trash_purge_receipt_delete',
    'before_trash_purge_blob_unlink',
    'after_trash_purge_blob_delete',
    'before_trash_purge_state_commit',
    'after_trash_purge_binding_commit',
    'after_trash_purge_trash_commit',
    'after_trash_purge_state_commit'
  ];
  for (const stage of stages) {
    await t.test(stage, async (context) => {
      const fixture = await makeProject();
      context.after(() => rm(fixture.root, { recursive: true, force: true }));
      const { rootImageId } = await initialIdentity(fixture);
      const receipt = await readJson(receiptPath(fixture, rootImageId));
      const deleted = await fixture.service.deleteImages({
        projectId: PROJECT_ID,
        imageId: rootImageId,
        scope: 'asset'
      });
      let injected = false;
      const crashing = fixture.createService({
        lifecycleFault: async (candidate) => {
          if (candidate !== stage || injected) return;
          injected = true;
          const error = new Error(`crash:${stage}`);
          error.simulateProcessCrash = true;
          throw error;
        }
      });
      await assert.rejects(crashing.permanentlyDeleteTrash({
        projectId: PROJECT_ID,
        deletionId: deleted.deletionId
      }), new RegExp(`crash:${stage}`, 'u'));

      const purgeJournalPath = galleryPath(
        fixture, 'trash-purges', `${deleted.deletionId}.json`
      );
      let replacementIdentity = null;
      if (stage === 'after_trash_purge_state_commit') {
        const journalBytes = await readFile(purgeJournalPath);
        await rm(purgeJournalPath, { force: true });
        await writeFile(purgeJournalPath, journalBytes);
        replacementIdentity = await lstat(purgeJournalPath, { bigint: true });
      }

      const restarted = fixture.createService();
      const gallery = await restarted.list({ projectId: PROJECT_ID, refresh: true });
      assert.equal(gallery.assets.some((asset) => asset.assetId === ASSET_ID), false);
      assert.deepEqual((await restarted.listTrash({ projectId: PROJECT_ID })).entries, []);
      await assert.rejects(access(receiptPath(fixture, rootImageId)), { code: 'ENOENT' });
      await assert.rejects(
        access(join(fixture.root, ...receipt.blobPath.split('/'))),
        { code: 'ENOENT' }
      );
      const purgeJournal = await readJson(purgeJournalPath);
      assert.equal(purgeJournal.kind, 'gallery-trash-purge');
      if (replacementIdentity) {
        const retained = await lstat(purgeJournalPath, { bigint: true });
        assert.equal(retained.dev, replacementIdentity.dev);
        assert.equal(retained.ino, replacementIdentity.ino);
      }
    });
  }
});

test('purge preserves a same-byte external blob replacement across restart', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const { rootImageId } = await initialIdentity(fixture);
  const receipt = await readJson(receiptPath(fixture, rootImageId));
  const blobAbsolute = join(fixture.root, ...receipt.blobPath.split('/'));
  const deleted = await fixture.service.deleteImages({
    projectId: PROJECT_ID,
    imageId: rootImageId,
    scope: 'asset'
  });
  let injected = false;
  const crashing = fixture.createService({
    lifecycleFault: async (stage) => {
      if (stage !== 'before_trash_purge_blob_unlink' || injected) return;
      injected = true;
      const error = new Error('crash:replace-purge-blob');
      error.simulateProcessCrash = true;
      throw error;
    }
  });
  await assert.rejects(crashing.permanentlyDeleteTrash({
    projectId: PROJECT_ID,
    deletionId: deleted.deletionId
  }), /crash:replace-purge-blob/u);
  await rm(blobAbsolute, { force: true });
  await writePng(fixture.root, receipt.blobPath, PRIMARY_PNG);

  const restarted = fixture.createService();
  const gallery = await restarted.list({ projectId: PROJECT_ID, refresh: true });
  assert.equal(gallery.assets.some((asset) => asset.assetId === ASSET_ID), false);
  assert.deepEqual((await restarted.listTrash({ projectId: PROJECT_ID })).entries, []);
  assert.deepEqual(await readFile(blobAbsolute), PRIMARY_PNG);
});

test('purge fails closed without deleting a same-byte external receipt replacement', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const { rootImageId } = await initialIdentity(fixture);
  const storedReceiptPath = receiptPath(fixture, rootImageId);
  const originalReceipt = await readFile(storedReceiptPath);
  const deleted = await fixture.service.deleteImages({
    projectId: PROJECT_ID,
    imageId: rootImageId,
    scope: 'asset'
  });
  const crashing = fixture.createService({
    lifecycleFault: async (stage) => {
      if (stage !== 'before_trash_purge_receipt_unlink') return;
      const error = new Error('crash:replace-purge-receipt');
      error.simulateProcessCrash = true;
      throw error;
    }
  });
  await assert.rejects(crashing.permanentlyDeleteTrash({
    projectId: PROJECT_ID,
    deletionId: deleted.deletionId
  }), /crash:replace-purge-receipt/u);
  await rm(storedReceiptPath, { force: true });
  await writeFile(storedReceiptPath, originalReceipt);

  await assert.rejects(fixture.createService().list({
    projectId: PROJECT_ID,
    refresh: true
  }), { code: 'GALLERY_TRASH_PURGE_OWNERSHIP_CONFLICT' });
  assert.deepEqual(await readFile(storedReceiptPath), originalReceipt);
  await access(galleryPath(fixture, 'trash-purges', `${deleted.deletionId}.json`));
});

test('purge uses ownership captured by logical delete instead of adopting later replacements',
  async (t) => {
    await t.test('receipt', async (context) => {
      const fixture = await makeProject();
      context.after(() => rm(fixture.root, { recursive: true, force: true }));
      const { rootImageId } = await initialIdentity(fixture);
      const storedReceiptPath = receiptPath(fixture, rootImageId);
      const bytes = await readFile(storedReceiptPath);
      const deleted = await fixture.service.deleteImages({
        projectId: PROJECT_ID,
        imageId: rootImageId,
        scope: 'asset'
      });
      await rm(storedReceiptPath, { force: true });
      await writeFile(storedReceiptPath, bytes);

      await assert.rejects(fixture.service.permanentlyDeleteTrash({
        projectId: PROJECT_ID,
        deletionId: deleted.deletionId
      }), { code: 'GALLERY_TRASH_PURGE_OWNERSHIP_CONFLICT' });
      assert.deepEqual(await readFile(storedReceiptPath), bytes);
    });

    await t.test('blob', async (context) => {
      const fixture = await makeProject();
      context.after(() => rm(fixture.root, { recursive: true, force: true }));
      const { rootImageId } = await initialIdentity(fixture);
      const receipt = await readJson(receiptPath(fixture, rootImageId));
      const blobAbsolute = join(fixture.root, ...receipt.blobPath.split('/'));
      const deleted = await fixture.service.deleteImages({
        projectId: PROJECT_ID,
        imageId: rootImageId,
        scope: 'asset'
      });
      await rm(blobAbsolute, { force: true });
      await writePng(fixture.root, receipt.blobPath, PRIMARY_PNG);

      await fixture.service.permanentlyDeleteTrash({
        projectId: PROJECT_ID,
        deletionId: deleted.deletionId
      });
      assert.deepEqual(await readFile(blobAbsolute), PRIMARY_PNG);
    });
  });

test('logical delete rejects same-byte receipt and blob replacement after ownership capture',
  async (t) => {
    const fixture = await makeProject();
    t.after(() => rm(fixture.root, { recursive: true, force: true }));
    const { rootImageId } = await initialIdentity(fixture);
    const storedReceiptPath = receiptPath(fixture, rootImageId);
    const receiptBytes = await readFile(storedReceiptPath);
    const receipt = JSON.parse(receiptBytes.toString('utf8'));
    const blobAbsolute = join(fixture.root, ...receipt.blobPath.split('/'));
    let replaced = false;
    const service = fixture.createService({
      lifecycleFault: async (stage) => {
        if (stage !== 'after_receipt_blob_verify' || replaced) return;
        replaced = true;
        await rm(storedReceiptPath, { force: true });
        await writeFile(storedReceiptPath, receiptBytes);
        await rm(blobAbsolute, { force: true });
        await writePng(fixture.root, receipt.blobPath, PRIMARY_PNG);
      }
    });

    await assert.rejects(service.deleteImages({
      projectId: PROJECT_ID,
      imageId: rootImageId,
      scope: 'asset'
    }), { code: 'GALLERY_TRASH_PURGE_OWNERSHIP_CONFLICT' });
    assert.equal(replaced, true);
    assert.deepEqual(await readFile(storedReceiptPath), receiptBytes);
    assert.deepEqual(await readFile(blobAbsolute), PRIMARY_PNG);
    assert.deepEqual((await fixture.createService().listTrash({ projectId: PROJECT_ID })).entries, []);
  });

test('logical delete binds purge ownership to the receipt and blob verification read', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const { rootImageId } = await initialIdentity(fixture);
  const storedReceiptPath = receiptPath(fixture, rootImageId);
  const receiptBytes = await readFile(storedReceiptPath);
  const receipt = JSON.parse(receiptBytes.toString('utf8'));
  const blobAbsolute = join(fixture.root, ...receipt.blobPath.split('/'));
  let replaced = false;
  const service = fixture.createService({
    loadReceipts: async (projectRoot, paths, options) => {
      const loaded = await loadReceipts(projectRoot, paths, options);
      if (!options?.includeOwnership || replaced) return loaded;
      replaced = true;
      await rm(storedReceiptPath, { force: true });
      await writeFile(storedReceiptPath, receiptBytes);
      await rm(blobAbsolute, { force: true });
      await writePng(fixture.root, receipt.blobPath, PRIMARY_PNG);
      return loaded;
    }
  });

  await assert.rejects(service.deleteImages({
    projectId: PROJECT_ID,
    imageId: rootImageId,
    scope: 'asset'
  }), { code: 'GALLERY_TRASH_PURGE_OWNERSHIP_CONFLICT' });
  assert.equal(replaced, true);
  assert.deepEqual(await readFile(storedReceiptPath), receiptBytes);
  assert.deepEqual(await readFile(blobAbsolute), PRIMARY_PNG);
  assert.deepEqual((await fixture.createService().listTrash({ projectId: PROJECT_ID })).entries, []);
});

test('logical delete rejects a selected receipt omitted during ownership loading', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const { rootImageId } = await initialIdentity(fixture);
  const storedReceiptPath = receiptPath(fixture, rootImageId);
  const receiptBytes = await readFile(storedReceiptPath);
  let replaced = false;
  const service = fixture.createService({
    loadReceipts: async (projectRoot, paths, options) => {
      if (!options?.includeOwnership || replaced) {
        return loadReceipts(projectRoot, paths, options);
      }
      await rm(storedReceiptPath, { force: true });
      const loaded = await loadReceipts(projectRoot, paths, options);
      await writeFile(storedReceiptPath, receiptBytes);
      replaced = true;
      return loaded;
    }
  });

  await assert.rejects(service.deleteImages({
    projectId: PROJECT_ID,
    imageId: rootImageId,
    scope: 'asset'
  }), { code: 'GALLERY_TRASH_PURGE_OWNERSHIP_CONFLICT' });
  assert.equal(replaced, true);
  assert.deepEqual(await readFile(storedReceiptPath), receiptBytes);
  assert.deepEqual((await fixture.createService().listTrash({ projectId: PROJECT_ID })).entries, []);
});

test('permanent purge keeps every required receipt namespace bound through trash commit',
  async (t) => {
    await t.test('receipt omitted during raw load', async (context) => {
      const fixture = await makeProject();
      context.after(() => rm(fixture.root, { recursive: true, force: true }));
      const { rootImageId } = await initialIdentity(fixture);
      const storedReceiptPath = receiptPath(fixture, rootImageId);
      const receiptBytes = await readFile(storedReceiptPath);
      const deleted = await fixture.service.deleteImages({
        projectId: PROJECT_ID,
        imageId: rootImageId,
        scope: 'asset'
      });
      let replaced = false;
      const service = fixture.createService({
        loadReceipts: async (projectRoot, paths, options) => {
          if (!Object.hasOwn(options ?? {}, 'includeOwnership') || replaced) {
            return loadReceipts(projectRoot, paths, options);
          }
          await rm(storedReceiptPath, { force: true });
          const loaded = await loadReceipts(projectRoot, paths, options);
          await writeFile(storedReceiptPath, receiptBytes);
          replaced = true;
          return loaded;
        }
      });

      await assert.rejects(service.permanentlyDeleteTrash({
        projectId: PROJECT_ID,
        deletionId: deleted.deletionId
      }), { code: 'GALLERY_TRASH_PURGE_OWNERSHIP_CONFLICT' });
      assert.deepEqual(await readFile(storedReceiptPath), receiptBytes);
      assert.equal((await readJson(galleryPath(fixture, 'trash-state.v1.json'))).entries.length, 1);
    });

    await t.test('receipt recreated after exact unlink', async (context) => {
      const fixture = await makeProject();
      context.after(() => rm(fixture.root, { recursive: true, force: true }));
      const { rootImageId } = await initialIdentity(fixture);
      const storedReceiptPath = receiptPath(fixture, rootImageId);
      const receiptBytes = await readFile(storedReceiptPath);
      const deleted = await fixture.service.deleteImages({
        projectId: PROJECT_ID,
        imageId: rootImageId,
        scope: 'asset'
      });
      let recreated = false;
      const service = fixture.createService({
        lifecycleFault: async (stage) => {
          if (stage !== 'after_trash_purge_receipt_delete' || recreated) return;
          recreated = true;
          await writeFile(storedReceiptPath, receiptBytes);
        }
      });

      await assert.rejects(service.permanentlyDeleteTrash({
        projectId: PROJECT_ID,
        deletionId: deleted.deletionId
      }), { code: 'GALLERY_TRASH_PURGE_OWNERSHIP_CONFLICT' });
      assert.equal(recreated, true);
      assert.deepEqual(await readFile(storedReceiptPath), receiptBytes);
      assert.equal((await readJson(galleryPath(fixture, 'trash-state.v1.json'))).entries.length, 1);
    });
  });

test('completed purge journal permanently suppresses a recreated required receipt', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const { rootImageId } = await initialIdentity(fixture);
  const storedReceiptPath = receiptPath(fixture, rootImageId);
  const receiptBytes = await readFile(storedReceiptPath);
  const receipt = JSON.parse(receiptBytes.toString('utf8'));
  const blobAbsolute = join(fixture.root, ...receipt.blobPath.split('/'));
  const deleted = await fixture.service.deleteImages({
    projectId: PROJECT_ID,
    imageId: rootImageId,
    scope: 'asset'
  });
  await fixture.service.permanentlyDeleteTrash({
    projectId: PROJECT_ID,
    deletionId: deleted.deletionId
  });
  await writeFile(storedReceiptPath, receiptBytes);
  await writePng(fixture.root, receipt.blobPath, PRIMARY_PNG);

  const gallery = await fixture.createService().list({ projectId: PROJECT_ID, refresh: true });
  assert.equal(gallery.assets.some((asset) => asset.assetId === ASSET_ID), false);
  assert.deepEqual((await fixture.createService().listTrash({ projectId: PROJECT_ID })).entries, []);
  assert.deepEqual(await readFile(storedReceiptPath), receiptBytes);
  assert.deepEqual(await readFile(blobAbsolute), PRIMARY_PNG);
});

test('permanent purge tombstones the historical alias derived from a formal receipt', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  await initialIdentity(fixture);
  const assetId = 'CHAR-009-EP1';
  const assetName = '别名测试';
  const formalImageId = imageId('formal-alias-tombstone');
  const stagedPath = `输出/资产图/角色/${assetId}_${assetName}.png`;
  const fingerprint = sha256(Buffer.from(formalImageId));
  await writeJson(join(fixture.root, 'cache', '出图队列.json'), {
    version: 4,
    items: [{
      key: `角色:${assetId}`,
      sheetName: '角色',
      assetId,
      assetName,
      prompt: '普通 formal 出图',
      outputPath: stagedPath,
      inputFingerprint: fingerprint
    }]
  });
  await writeJson(join(fixture.root, 'cache', '出图进度.json'), {
    version: 3,
    items: {
      [`角色:${assetId}`]: {
        status: 'running',
        outputPath: stagedPath,
        inputFingerprint: fingerprint,
        updatedAt: '2026-08-30T02:05:00.000Z'
      }
    }
  });
  await writePng(fixture.root, stagedPath, OTHER_PNG);
  await fixture.service.registerReceipt({
    projectId: PROJECT_ID,
    receipt: {
      version: 1,
      imageId: formalImageId,
      assetKey: `characters:${assetId}`,
      assetId,
      assetName,
      assetType: 'characters',
      parentImageId: null,
      backend: 'builtin',
      status: 'current',
      outputPath: stagedPath,
      usedPrompt: '普通 formal 出图',
      promptSource: 'exact',
      revisionInstruction: '',
      inputFingerprint: fingerprint,
      file: { sha256: sha256(OTHER_PNG), size: OTHER_PNG.length, width: 1, height: 1 },
      createdAt: '2026-08-30T02:06:00.000Z'
    }
  });
  const formalReceipt = await readJson(receiptPath(fixture, formalImageId));
  const formalBlobAbsolute = join(fixture.root, ...formalReceipt.blobPath.split('/'));
  await writeJson(join(fixture.root, 'cache', '出图进度.json'), {
    version: 3,
    items: {
      [`角色:${assetId}`]: {
        status: 'completed',
        backend: 'builtin',
        outputPath: stagedPath,
        inputFingerprint: fingerprint,
        updatedAt: '2026-08-30T02:07:00.000Z'
      }
    }
  });
  const deleted = await fixture.service.deleteImages({
    projectId: PROJECT_ID,
    imageId: formalImageId,
    scope: 'asset'
  });
  await fixture.service.permanentlyDeleteTrash({
    projectId: PROJECT_ID,
    deletionId: deleted.deletionId
  });
  await assert.rejects(access(formalBlobAbsolute), { code: 'ENOENT' });
  await writePng(fixture.root, stagedPath, OTHER_PNG);

  const gallery = await fixture.createService().list({ projectId: PROJECT_ID, refresh: true });
  assert.equal(gallery.assets.some((asset) => asset.assetId === assetId), false);
  await assert.rejects(access(formalBlobAbsolute), { code: 'ENOENT' });

  await writePng(fixture.root, formalReceipt.blobPath, PRIMARY_PNG);
  const externalBlobIdentity = fileIdentity(await lstat(formalBlobAbsolute, { bigint: true }));
  const restarted = await fixture.createService().list({ projectId: PROJECT_ID, refresh: true });
  assert.equal(restarted.assets.some((asset) => asset.assetId === assetId), false);
  assert.deepEqual(
    fileIdentity(await lstat(formalBlobAbsolute, { bigint: true })),
    externalBlobIdentity
  );
  assert.deepEqual(await readFile(formalBlobAbsolute), PRIMARY_PNG);

  const replacementAssetId = 'CHAR-010-EP1';
  await writeJson(join(fixture.root, 'cache', '出图队列.json'), {
    version: 4,
    items: [{
      key: `角色:${replacementAssetId}`,
      sheetName: '角色',
      assetId: replacementAssetId,
      assetName: '路径复用',
      prompt: '永久删除后复用 delivery path',
      outputPath: stagedPath,
      inputFingerprint: 'replacement-historical-import'
    }]
  });
  await writeJson(join(fixture.root, 'cache', '出图进度.json'), {
    version: 3,
    items: {
      [`角色:${replacementAssetId}`]: {
        status: 'completed',
        backend: 'builtin',
        outputPath: stagedPath,
        inputFingerprint: 'replacement-historical-import',
        updatedAt: '2026-08-30T02:08:00.000Z'
      }
    }
  });
  await writePng(fixture.root, stagedPath, PRIMARY_PNG);
  const reused = await fixture.createService().list({ projectId: PROJECT_ID, refresh: true });
  assert.equal(reused.assets.some((asset) => asset.assetId === assetId), false);
  assert.equal(reused.assets.some((asset) => asset.assetId === replacementAssetId), true);
  assert.deepEqual(await readFile(formalBlobAbsolute), PRIMARY_PNG);
  const purgeJournalPath = galleryPath(fixture, 'trash-purges', `${deleted.deletionId}.json`);
  const legacyJournal = await readJson(purgeJournalPath);
  delete legacyJournal.tombstoneProjectionVersion;
  legacyJournal.purgedImageIds = [formalImageId];
  await writeJson(purgeJournalPath, legacyJournal);
  await rm(galleryPath(fixture, 'index.json'), { force: true });
  await assert.rejects(fixture.createService().list({
    projectId: PROJECT_ID,
    refresh: true
  }), { code: 'GALLERY_TRASH_PURGE_TOMBSTONE_INCOMPLETE' });
});

test('permanent purge tombstones reject normal receipt and external import replays',
  async (t) => {
    await t.test('receipt registration', async (context) => {
      const fixture = await makeProject();
      context.after(() => rm(fixture.root, { recursive: true, force: true }));
      const { rootImageId } = await initialIdentity(fixture);
      const receipt = await readJson(receiptPath(fixture, rootImageId));
      const deleted = await fixture.service.deleteImages({
        projectId: PROJECT_ID,
        imageId: rootImageId,
        scope: 'asset'
      });
      await fixture.service.permanentlyDeleteTrash({
        projectId: PROJECT_ID,
        deletionId: deleted.deletionId
      });
      const blobAbsolute = join(fixture.root, ...receipt.blobPath.split('/'));
      await rm(blobAbsolute, { force: true });
      await writePng(fixture.root, receipt.source.path, PRIMARY_PNG);
      await assert.rejects(access(blobAbsolute), { code: 'ENOENT' });

      await assert.rejects(fixture.service.registerReceipt({
        projectId: PROJECT_ID,
        receipt
      }), { code: 'GALLERY_IMAGE_PERMANENTLY_DELETED' });
      await assert.rejects(access(blobAbsolute), { code: 'ENOENT' });
      assert.equal((await fixture.service.list({ projectId: PROJECT_ID })).assets
        .some((asset) => asset.assetId === ASSET_ID), false);
      assert.equal((await fixture.createService().list({ projectId: PROJECT_ID, refresh: true })).assets
        .some((asset) => asset.assetId === ASSET_ID), false);
    });

    await t.test('external import replay', async (context) => {
      const fixture = await makeProject();
      context.after(() => rm(fixture.root, { recursive: true, force: true }));
      await initialIdentity(fixture);
      const importId = '1234567890abcdef1234567890abcdef';
      const stagedPath = '.ka/state/gallery/import-staging/purge-replay.png';
      await writePng(fixture.root, stagedPath, OTHER_PNG);
      const imported = await fixture.service.importExternalImage({
        projectId: PROJECT_ID,
        importId,
        sourceName: 'purge-replay.png',
        normalizedSourcePath: stagedPath
      });
      const deleted = await fixture.service.deleteImages({
        projectId: PROJECT_ID,
        imageId: imported.imageId,
        scope: 'asset'
      });
      await fixture.service.permanentlyDeleteTrash({
        projectId: PROJECT_ID,
        deletionId: deleted.deletionId
      });

      await assert.rejects(fixture.service.importExternalImage({
        projectId: PROJECT_ID,
        importId,
        sourceName: 'purge-replay.png',
        normalizedSourcePath: stagedPath
      }), { code: 'GALLERY_IMAGE_PERMANENTLY_DELETED' });
      assert.equal((await fixture.service.list({ projectId: PROJECT_ID })).assets
        .some((asset) => asset.assetId === `external-${importId}`), false);
      assert.equal((await fixture.createService().list({ projectId: PROJECT_ID, refresh: true })).assets
        .some((asset) => asset.assetId === `external-${importId}`), false);
    });
  });

test('permanent purge replays a source unlink completed before its restart checkpoint', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const { rootImageId } = await initialIdentity(fixture);
  const deleted = await fixture.service.deleteImages({
    projectId: PROJECT_ID,
    imageId: rootImageId,
    scope: 'asset'
  });
  await writePng(fixture.root, PRIMARY_PATH, PRIMARY_PNG);
  const trashPath = galleryPath(fixture, 'trash-state.v1.json');
  const trash = await readJson(trashPath);
  trash.entries[0].versions[0].sourceIdentity = fileIdentity(await lstat(
    fixture.primaryAbsolute, { bigint: true }
  ));
  await writeJson(trashPath, trash);
  let injected = false;
  const crashing = fixture.createService({
    lifecycleFault: async (stage) => {
      if (stage !== 'after_trash_purge_source_delete' || injected) return;
      injected = true;
      const error = new Error('crash:purge-source-delete');
      error.simulateProcessCrash = true;
      throw error;
    }
  });
  await assert.rejects(crashing.permanentlyDeleteTrash({
    projectId: PROJECT_ID,
    deletionId: deleted.deletionId
  }), /crash:purge-source-delete/u);
  await assert.rejects(access(fixture.primaryAbsolute), { code: 'ENOENT' });

  const restarted = fixture.createService();
  assert.equal((await restarted.list({ projectId: PROJECT_ID, refresh: true })).assets
    .some((asset) => asset.assetId === ASSET_ID), false);
  assert.deepEqual((await restarted.listTrash({ projectId: PROJECT_ID })).entries, []);
});

test('restore preserves explicit approval across normal, whole-asset, and crash replay paths',
  async (t) => {
    const scenarios = [
      { name: 'existing group', wholeAsset: false, crash: false },
      { name: 'whole asset', wholeAsset: true, crash: false },
      { name: 'after trash persist replay', wholeAsset: false, crash: true }
    ];
    for (const scenario of scenarios) {
      await t.test(scenario.name, async (context) => {
        const fixture = await makeProject();
        context.after(() => rm(fixture.root, { recursive: true, force: true }));
        const { rootImageId } = await initialIdentity(fixture);
        const revisionImageId = imageId(`approved-${scenario.name}`);
        const revisionPath = `输出/资产图/返修/角色/${ASSET_ID}/${revisionImageId}.png`;
        await writePng(fixture.root, revisionPath, OTHER_PNG);
        const registered = await fixture.service.registerReceipt({
          projectId: PROJECT_ID,
          receipt: primaryRevisionRequest({
            parentImageId: rootImageId,
            childImageId: revisionImageId,
            outputPath: revisionPath
          })
        });
        await fixture.service.setCurrent({
          projectId: PROJECT_ID,
          imageId: revisionImageId,
          operationId: sha256(Buffer.from(`approve-${scenario.name}`)).slice(0, 32)
        });
        if (!scenario.wholeAsset) {
          await fixture.service.setCurrent({
            projectId: PROJECT_ID,
            imageId: rootImageId,
            operationId: sha256(Buffer.from(`demote-${scenario.name}`)).slice(0, 32)
          });
        }
        const deleted = await fixture.service.deleteImages({
          projectId: PROJECT_ID,
          imageId: scenario.wholeAsset ? rootImageId : revisionImageId,
          scope: scenario.wholeAsset ? 'asset' : 'branch'
        });
        if (scenario.wholeAsset) {
          await writePng(fixture.root, PRIMARY_PATH, OTHER_PNG);
        }
        if (scenario.crash) {
          const crashing = fixture.createService({
            lifecycleFault: async (stage) => {
              if (stage !== 'after_restore_trash_persist') return;
              const error = new Error('crash:approval-restore');
              error.simulateProcessCrash = true;
              throw error;
            }
          });
          await assert.rejects(crashing.restoreTrash({
            projectId: PROJECT_ID,
            deletionId: deleted.deletionId
          }), /crash:approval-restore/u);
        } else {
          await fixture.service.restoreTrash({
            projectId: PROJECT_ID,
            deletionId: deleted.deletionId
          });
        }
        const restarted = fixture.createService();
        if (scenario.wholeAsset) {
          const gallery = await restarted.list({ projectId: PROJECT_ID, refresh: true });
          assert.equal(gallery.assets.find((asset) => asset.assetId === ASSET_ID).currentImageId,
            revisionImageId);
          const currentState = await readJson(galleryPath(fixture, 'current.json'));
          assert.equal(currentState.approvedImageIds.includes(revisionImageId), true);
        } else {
          const group = await restarted.getImageGroup({
            projectId: PROJECT_ID,
            groupId: registered.groupId
          });
          assert.equal(group.historyVersions.find((version) => (
            version.imageId === revisionImageId
          ))?.reviewStatus, 'history');
          const gallery = await restarted.list({ projectId: PROJECT_ID, refresh: true });
          assert.equal(gallery.assets.find((asset) => asset.assetId === ASSET_ID)
            .pendingReviewCount, 0);
        }
      });
    }

    await t.test('unapproved pending revision remains pending after restore', async (context) => {
      const fixture = await makeProject();
      context.after(() => rm(fixture.root, { recursive: true, force: true }));
      const { rootImageId } = await initialIdentity(fixture);
      const revisionImageId = imageId('unapproved-restore');
      const revisionPath = `输出/资产图/返修/角色/${ASSET_ID}/${revisionImageId}.png`;
      await writePng(fixture.root, revisionPath, OTHER_PNG);
      const registered = await fixture.service.registerReceipt({
        projectId: PROJECT_ID,
        receipt: primaryRevisionRequest({
          parentImageId: rootImageId,
          childImageId: revisionImageId,
          outputPath: revisionPath
        })
      });
      const deleted = await fixture.service.deleteImages({
        projectId: PROJECT_ID,
        imageId: revisionImageId,
        scope: 'branch'
      });
      await fixture.service.restoreTrash({
        projectId: PROJECT_ID,
        deletionId: deleted.deletionId
      });

      const group = await fixture.createService().getImageGroup({
        projectId: PROJECT_ID,
        groupId: registered.groupId
      });
      assert.equal(group.historyVersions.find((version) => (
        version.imageId === revisionImageId
      ))?.reviewStatus, 'pending');
    });
  });
