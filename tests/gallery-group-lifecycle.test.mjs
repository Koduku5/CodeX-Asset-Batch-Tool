import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  access, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, utimes, writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { createGalleryService } from '../src/server/gallery-service.mjs';
import { fileIdentity } from '../src/server/gallery/publication-identity.mjs';
import { setWindowsCreationTime } from './support/windows-creation-time.mjs';

const PRIMARY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);
const DERIVED_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
  'base64'
);
const PROJECT_ID = 'gallery-group-lifecycle';
const ASSET_ID = 'CHAR-001-EP1';
const ASSET_NAME = '赵婉';
const ASSET_KEY = `characters:${ASSET_ID}`;
const PRIMARY_PATH = `输出/资产图/角色/${ASSET_ID}_${ASSET_NAME}.png`;
const SECOND_ASSET_ID = 'CHAR-002-EP1';
const SECOND_ASSET_NAME = '沈砚';
const SECOND_ASSET_KEY = `characters:${SECOND_ASSET_ID}`;
const SECOND_PRIMARY_PATH = `输出/资产图/角色/${SECOND_ASSET_ID}_${SECOND_ASSET_NAME}.png`;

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

const makeProject = async ({ dependencies = {} } = {}) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-gallery-group-lifecycle-'));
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
  const createService = (extraDependencies = {}) => createGalleryService({
    resolveProjectRoot: async () => ({ rootPath: root }),
    clock: () => new Date('2026-08-30T02:00:00.000Z'),
    dependencies: { ...dependencies, ...extraDependencies }
  });
  return { root, primaryAbsolute, service: createService(), createService };
};

const derivedReceipt = ({ parentImageId, childImageId, createdAt, originKind }) => ({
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
  prompt: '角色三视图提示词',
  promptSource: 'exact',
  revisionInstruction: '修正角色三视图',
  storedStatus: 'pending',
  inputFingerprint: sha256(Buffer.from(childImageId)),
  source: {
    path: `输出/资产图/返修/角色/${ASSET_ID}/${childImageId}.png`,
    size: DERIVED_PNG.length,
    sha256: sha256(DERIVED_PNG),
    width: 1,
    height: 1
  },
  createdAt
});

const registerDerived = async (fixture, parentImageId, seed, originKind, createdAt) => {
  const childImageId = imageId(seed);
  const receipt = derivedReceipt({ parentImageId, childImageId, originKind, createdAt });
  await writePng(fixture.root, receipt.source.path, DERIVED_PNG);
  const registered = await fixture.service.registerReceipt({ projectId: PROJECT_ID, receipt });
  return { childImageId, registered };
};

const registerPrimaryRevision = async (fixture, parentImageId, seed, createdAt) => {
  const childImageId = imageId(seed);
  const outputPath = `输出/资产图/返修/角色/${ASSET_ID}/${childImageId}.png`;
  await writePng(fixture.root, outputPath, DERIVED_PNG);
  const registered = await fixture.service.registerReceipt({
    projectId: PROJECT_ID,
    receipt: {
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
      usedPrompt: '主图返修提示词',
      promptSource: 'exact',
      revisionInstruction: '修正主图',
      inputFingerprint: sha256(Buffer.from(childImageId)),
      sourceFile: { path: PRIMARY_PATH, sha256: sha256(PRIMARY_PNG), size: PRIMARY_PNG.length },
      file: {
        sha256: sha256(DERIVED_PNG),
        size: DERIVED_PNG.length,
        width: 1,
        height: 1
      },
      createdAt
    }
  });
  return { childImageId, registered };
};

const registerSecondPrimary = async (fixture) => {
  const rootImageId = imageId('second-primary-root');
  await writePng(fixture.root, SECOND_PRIMARY_PATH, PRIMARY_PNG);
  const root = await fixture.service.registerReceipt({
    projectId: PROJECT_ID,
    receipt: {
      version: 1,
      imageId: rootImageId,
      assetKey: SECOND_ASSET_KEY,
      assetId: SECOND_ASSET_ID,
      assetName: SECOND_ASSET_NAME,
      assetType: 'characters',
      parentImageId: null,
      backend: 'builtin',
      status: 'current',
      outputPath: SECOND_PRIMARY_PATH,
      usedPrompt: '第二资产主图提示词',
      promptSource: 'exact',
      revisionInstruction: '',
      inputFingerprint: sha256(Buffer.from(rootImageId)),
      file: {
        sha256: sha256(PRIMARY_PNG),
        size: PRIMARY_PNG.length,
        width: 1,
        height: 1
      },
      createdAt: '2026-08-30T02:00:30.000Z'
    }
  });
  const revisionImageId = imageId('second-primary-revision');
  const revisionPath = `输出/资产图/返修/角色/${SECOND_ASSET_ID}/${revisionImageId}.png`;
  await writePng(fixture.root, revisionPath, DERIVED_PNG);
  await fixture.service.registerReceipt({
    projectId: PROJECT_ID,
    receipt: {
      version: 1,
      imageId: revisionImageId,
      assetKey: SECOND_ASSET_KEY,
      assetId: SECOND_ASSET_ID,
      assetName: SECOND_ASSET_NAME,
      assetType: 'characters',
      parentImageId: rootImageId,
      backend: 'builtin',
      status: 'pending_review',
      outputPath: revisionPath,
      usedPrompt: '第二资产返修提示词',
      promptSource: 'exact',
      revisionInstruction: '修正第二资产主图',
      inputFingerprint: sha256(Buffer.from(revisionImageId)),
      sourceFile: {
        path: SECOND_PRIMARY_PATH,
        sha256: sha256(PRIMARY_PNG),
        size: PRIMARY_PNG.length
      },
      file: {
        sha256: sha256(DERIVED_PNG),
        size: DERIVED_PNG.length,
        width: 1,
        height: 1
      },
      createdAt: '2026-08-30T02:01:30.000Z'
    }
  });
  return { rootImageId, revisionImageId, groupId: root.groupId };
};

test('derived current delete and restore preserve group identity without replaying auto-current', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const primaryImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
    .assets[0].currentImageId;
  const first = await registerDerived(
    fixture, primaryImageId, 'derived-lifecycle-first', 'derivation', '2026-08-30T02:01:00.000Z'
  );
  const second = await registerDerived(
    fixture, first.childImageId, 'derived-lifecycle-second', 'revision', '2026-08-30T02:02:00.000Z'
  );

  const deleted = await fixture.service.deleteImages({
    projectId: PROJECT_ID,
    imageId: second.childImageId,
    scope: 'branch'
  });
  let group = await fixture.service.getImageGroup({
    projectId: PROJECT_ID,
    groupId: second.registered.groupId
  });
  assert.equal(group.currentVersionId, first.childImageId);
  assert.deepEqual(group.historyVersions, []);
  const trash = await fixture.service.listTrash({ projectId: PROJECT_ID });
  assert.deepEqual(trash.entries[0].versions, [{
    imageId: second.childImageId,
    assetKey: ASSET_KEY,
    groupId: second.registered.groupId,
    purpose: 'turnaround',
    versionId: second.childImageId,
    parentImageId: first.childImageId,
    sourceImageId: first.childImageId,
    wasCurrent: true
  }]);

  await fixture.service.restoreTrash({
    projectId: PROJECT_ID,
    deletionId: deleted.deletionId
  });
  group = await fixture.service.getImageGroup({
    projectId: PROJECT_ID,
    groupId: second.registered.groupId
  });
  assert.equal(group.currentVersionId, first.childImageId);
  assert.deepEqual(group.historyVersions.map((version) => version.imageId), [second.childImageId]);
  assert.equal(group.historyVersions[0].groupId, second.registered.groupId);
  assert.equal((await fixture.service.list({ projectId: PROJECT_ID })).assets[0].currentImageId,
    primaryImageId);
  assert.deepEqual(await readFile(fixture.primaryAbsolute), PRIMARY_PNG);
});

test('primary current and history deletion keep the stable output and restore as same-group history', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const originalImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
    .assets[0].currentImageId;
  const revision = await registerPrimaryRevision(
    fixture, originalImageId, 'primary-lifecycle-revision', '2026-08-30T02:01:00.000Z'
  );
  await fixture.service.setCurrent({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    operationId: '1'.repeat(32)
  });
  const publishedCurrent = JSON.parse(await readFile(join(
    fixture.root, '.ka', 'state', 'gallery', 'current.json'
  ), 'utf8'));
  assert.equal(
    typeof publishedCurrent.outputIdentityByGroup[revision.registered.groupId]?.inoExact,
    'string'
  );

  const deletedCurrent = await fixture.service.deleteImages({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    scope: 'branch'
  });
  const persistedTrash = JSON.parse(await readFile(join(
    fixture.root, '.ka', 'state', 'gallery', 'trash-state.v1.json'
  ), 'utf8')).entries.find((entry) => entry.deletionId === deletedCurrent.deletionId);
  assert.equal(
    typeof persistedTrash.outputOwnershipByGroup[revision.registered.groupId]?.identity?.inoExact,
    'string'
  );
  let primary = (await fixture.service.listImageGroups({
    projectId: PROJECT_ID,
    assetId: ASSET_ID
  })).groups.find((group) => group.groupType === 'primary');
  assert.equal(primary.currentVersionId, originalImageId);
  assert.deepEqual(await readFile(fixture.primaryAbsolute), PRIMARY_PNG);
  await fixture.service.restoreTrash({
    projectId: PROJECT_ID,
    deletionId: deletedCurrent.deletionId
  });
  primary = await fixture.service.getImageGroup({
    projectId: PROJECT_ID,
    groupId: revision.registered.groupId
  });
  assert.equal(primary.currentVersionId, originalImageId);
  assert.deepEqual(primary.historyVersions.map((version) => version.imageId), [revision.childImageId]);
  assert.deepEqual(await readFile(fixture.primaryAbsolute), PRIMARY_PNG);

  const deletedHistory = await fixture.service.deleteImages({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    scope: 'branch'
  });
  primary = await fixture.service.getImageGroup({
    projectId: PROJECT_ID,
    groupId: revision.registered.groupId
  });
  assert.equal(primary.currentVersionId, originalImageId);
  assert.deepEqual(primary.historyVersions, []);
  await fixture.service.restoreTrash({
    projectId: PROJECT_ID,
    deletionId: deletedHistory.deletionId
  });
  primary = await fixture.service.getImageGroup({
    projectId: PROJECT_ID,
    groupId: revision.registered.groupId
  });
  assert.equal(primary.currentVersionId, originalImageId);
  assert.deepEqual(primary.historyVersions.map((version) => version.imageId), [revision.childImageId]);
});

test('derived branch deletion and asset-wide deletion round-trip every original group current', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const primaryImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
    .assets[0].currentImageId;
  const first = await registerDerived(
    fixture, primaryImageId, 'derived-branch-first', 'derivation', '2026-08-30T02:01:00.000Z'
  );
  const second = await registerDerived(
    fixture, first.childImageId, 'derived-branch-second', 'revision', '2026-08-30T02:02:00.000Z'
  );
  const stableOutput = await readFile(fixture.primaryAbsolute);

  const branch = await fixture.service.deleteImages({
    projectId: PROJECT_ID,
    imageId: first.childImageId,
    scope: 'branch'
  });
  assert.equal(branch.deletedCount, 2);
  await assert.rejects(fixture.service.getImageGroup({
    projectId: PROJECT_ID,
    groupId: second.registered.groupId
  }), { code: 'GALLERY_IMAGE_GROUP_NOT_FOUND' });
  assert.deepEqual(await readFile(fixture.primaryAbsolute), stableOutput);
  await fixture.service.restoreTrash({ projectId: PROJECT_ID, deletionId: branch.deletionId });
  let derived = await fixture.service.getImageGroup({
    projectId: PROJECT_ID,
    groupId: second.registered.groupId
  });
  assert.equal(derived.currentVersionId, second.childImageId);
  assert.deepEqual(derived.historyVersions.map((version) => version.imageId), [first.childImageId]);

  const asset = await fixture.service.deleteImages({
    projectId: PROJECT_ID,
    imageId: primaryImageId,
    scope: 'asset'
  });
  assert.equal(asset.deletedCount, 3);
  assert.equal((await fixture.service.list({ projectId: PROJECT_ID })).assets.length, 0);
  await fixture.service.restoreTrash({ projectId: PROJECT_ID, deletionId: asset.deletionId });
  const groups = await fixture.service.listImageGroups({ projectId: PROJECT_ID, assetId: ASSET_ID });
  const primary = groups.groups.find((group) => group.groupType === 'primary');
  const derivedSummary = groups.groups.find((group) => group.groupType === 'derived');
  derived = await fixture.service.getImageGroup({
    projectId: PROJECT_ID,
    groupId: derivedSummary.groupId
  });
  assert.equal(primary.currentVersionId, primaryImageId);
  assert.equal(derived.currentVersionId, second.childImageId);
  assert.deepEqual(derived.historyVersions.map((version) => version.imageId), [first.childImageId]);
  assert.deepEqual(await readFile(fixture.primaryAbsolute), stableOutput);
});

test('restoring one asset preserves every unrelated output ownership token and current', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const firstImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
    .assets.find((asset) => asset.assetId === ASSET_ID).currentImageId;
  const second = await registerSecondPrimary(fixture);
  const before = JSON.parse(await readFile(join(
    fixture.root, '.ka', 'state', 'gallery', 'current.json'
  ), 'utf8'));
  const secondIdentity = before.outputIdentityByGroup[second.groupId];
  const secondCurrentImageId = before.currentByGroup[second.groupId];
  assert.equal(typeof secondIdentity?.inoExact, 'string');

  const deleted = await fixture.service.deleteImages({
    projectId: PROJECT_ID,
    imageId: firstImageId,
    scope: 'asset'
  });
  await fixture.service.restoreTrash({
    projectId: PROJECT_ID,
    deletionId: deleted.deletionId
  });

  const after = JSON.parse(await readFile(join(
    fixture.root, '.ka', 'state', 'gallery', 'current.json'
  ), 'utf8'));
  assert.deepEqual(after.outputIdentityByGroup[second.groupId], secondIdentity);
  assert.equal(after.unownedOutputByGroup[second.groupId], undefined);
  assert.equal(after.currentByGroup[second.groupId], secondCurrentImageId);
  await fixture.service.setCurrent({
    projectId: PROJECT_ID,
    imageId: second.revisionImageId,
    operationId: 'c'.repeat(32)
  });
  const secondOutput = join(fixture.root, ...SECOND_PRIMARY_PATH.split('/'));
  assert.deepEqual(await readFile(secondOutput), DERIVED_PNG);
});

test('stored index reload accepts owned, unowned, and missing primary delivery states', async (t) => {
  const cacheOnly = (fixture) => fixture.createService({
    loadReceipts: async () => {
      throw new Error('stored index was rejected');
    }
  });

  await t.test('owned', async (context) => {
    const fixture = await makeProject();
    context.after(() => rm(fixture.root, { recursive: true, force: true }));
    const expected = await fixture.service.list({ projectId: PROJECT_ID });
    const loaded = await cacheOnly(fixture).list({ projectId: PROJECT_ID });
    assert.equal(loaded.assets[0].currentImageId, expected.assets[0].currentImageId);
  });

  await t.test('missing', async (context) => {
    const fixture = await makeProject();
    context.after(() => rm(fixture.root, { recursive: true, force: true }));
    const expected = await fixture.service.list({ projectId: PROJECT_ID });
    await rm(fixture.primaryAbsolute);
    await fixture.createService().list({ projectId: PROJECT_ID, refresh: true });
    const loaded = await cacheOnly(fixture).list({ projectId: PROJECT_ID });
    assert.equal(loaded.assets[0].currentImageId, expected.assets[0].currentImageId);
  });

  await t.test('unowned', async (context) => {
    const fixture = await makeProject();
    context.after(() => rm(fixture.root, { recursive: true, force: true }));
    const primaryImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
      .assets[0].currentImageId;
    await rm(fixture.primaryAbsolute);
    await writeFile(fixture.primaryAbsolute, DERIVED_PNG);
    const deleted = await fixture.service.deleteImages({
      projectId: PROJECT_ID,
      imageId: primaryImageId,
      scope: 'asset'
    });
    await fixture.service.restoreTrash({
      projectId: PROJECT_ID,
      deletionId: deleted.deletionId
    });
    const currentState = JSON.parse(await readFile(join(
      fixture.root, '.ka', 'state', 'gallery', 'current.json'
    ), 'utf8'));
    const groupId = currentState.primaryGroupByAsset[ASSET_KEY];
    assert.equal(currentState.unownedOutputByGroup[groupId], primaryImageId);
    assert.equal(currentState.legacyUnsyncedOutputByGroup[groupId], primaryImageId);
    const loaded = await cacheOnly(fixture).list({ projectId: PROJECT_ID });
    assert.equal(loaded.assets[0].currentImageId, primaryImageId);
  });

  await t.test('unowned becomes missing without a stale legacy marker', async (context) => {
    const fixture = await makeProject();
    context.after(() => rm(fixture.root, { recursive: true, force: true }));
    const primaryImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
      .assets[0].currentImageId;
    await rm(fixture.primaryAbsolute);
    await writeFile(fixture.primaryAbsolute, DERIVED_PNG);
    const deleted = await fixture.service.deleteImages({
      projectId: PROJECT_ID,
      imageId: primaryImageId,
      scope: 'asset'
    });
    await fixture.service.restoreTrash({
      projectId: PROJECT_ID,
      deletionId: deleted.deletionId
    });
    await rm(fixture.primaryAbsolute);
    await fixture.createService().list({ projectId: PROJECT_ID, refresh: true });

    const currentState = JSON.parse(await readFile(join(
      fixture.root, '.ka', 'state', 'gallery', 'current.json'
    ), 'utf8'));
    const groupId = currentState.primaryGroupByAsset[ASSET_KEY];
    assert.equal(currentState.missingOutputByGroup[groupId], primaryImageId);
    assert.equal(currentState.unownedOutputByGroup[groupId], undefined);
    assert.equal(currentState.legacyUnsyncedOutputByGroup[groupId], undefined);
    const loaded = await cacheOnly(fixture).list({ projectId: PROJECT_ID });
    assert.equal(loaded.assets[0].currentImageId, primaryImageId);
  });
});

test('restart recovers a delete crash between trash, group state, and stable output publication', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const originalImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
    .assets[0].currentImageId;
  const revision = await registerPrimaryRevision(
    fixture, originalImageId, 'primary-delete-crash', '2026-08-30T02:01:00.000Z'
  );
  await fixture.service.setCurrent({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    operationId: '2'.repeat(32)
  });
  const crashing = fixture.createService({
    lifecycleFault: async (stage) => {
      if (stage !== 'after_trash_persist') return;
      const error = new Error('simulated lifecycle process crash');
      error.simulateProcessCrash = true;
      throw error;
    }
  });

  await assert.rejects(crashing.deleteImages({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    scope: 'branch'
  }), /simulated lifecycle process crash/u);

  const restarted = fixture.createService();
  const primary = (await restarted.listImageGroups({
    projectId: PROJECT_ID,
    assetId: ASSET_ID,
    refresh: true
  })).groups.find((group) => group.groupType === 'primary');
  assert.equal(primary.currentVersionId, originalImageId);
  assert.deepEqual(await readFile(fixture.primaryAbsolute), PRIMARY_PNG);
  const trash = await restarted.listTrash({ projectId: PROJECT_ID });
  assert.equal(trash.entries.length, 1);
  assert.equal(trash.entries[0].versions[0].imageId, revision.childImageId);
  assert.deepEqual((await restarted.readTrashImage({
    projectId: PROJECT_ID,
    deletionId: trash.entries[0].deletionId,
    imageId: revision.childImageId
  })).bytes, DERIVED_PNG);
});

test('delete crash replay is safe at receipt-blob, group-state, output, and cleanup windows', async (t) => {
  const stages = [
    'after_receipt_blob_verify',
    'after_group_persist',
    'after_lifecycle_output_candidate_reserve_unjournaled',
    'after_lifecycle_output_candidate_write_unjournaled',
    'after_lifecycle_output_candidate_sync',
    'after_lifecycle_output_backup_namespace_install_before_target_identity_capture',
    'after_lifecycle_output_backup_target_identity_journaled',
    'after_lifecycle_output_detach',
    'after_lifecycle_output_namespace_install_before_target_identity_capture',
    'after_lifecycle_output_target_identity_journaled',
    'after_lifecycle_output_namespace',
    'after_lifecycle_output_candidate_retire',
    'after_lifecycle_output_hash',
    'after_lifecycle_output_publish',
    'after_lifecycle_output_backup_cleanup',
    'after_output_publication',
    'after_source_cleanup'
  ];
  for (const stage of stages) {
    await t.test(stage, async (context) => {
      const fixture = await makeProject();
      context.after(() => rm(fixture.root, { recursive: true, force: true }));
      const originalImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
        .assets[0].currentImageId;
      const revision = await registerPrimaryRevision(
        fixture, originalImageId, `delete-crash-${stage}`, '2026-08-30T02:01:00.000Z'
      );
      const revisionSource = join(
        fixture.root,
        ...`输出/资产图/返修/角色/${ASSET_ID}/${revision.childImageId}.png`.split('/')
      );
      await fixture.service.setCurrent({
        projectId: PROJECT_ID,
        imageId: revision.childImageId,
        operationId: createHash('sha256').update(stage).digest('hex').slice(0, 32)
      });
      const receiptPath = join(
        fixture.root, '.ka', 'state', 'gallery', 'receipts', `${revision.childImageId}.json`
      );
      const immutableReceipt = await readFile(receiptPath, 'utf8');
      const crashing = fixture.createService({
        lifecycleFault: async (candidate) => {
          if (candidate !== stage) return;
          const error = new Error(`crash:${stage}`);
          error.simulateProcessCrash = true;
          throw error;
        }
      });
      await assert.rejects(crashing.deleteImages({
        projectId: PROJECT_ID,
        imageId: revision.childImageId,
        scope: 'branch'
      }), new RegExp(`crash:${stage}`, 'u'));

      if (stage === 'after_lifecycle_output_candidate_reserve_unjournaled') {
        const crashingAgain = fixture.createService({
          lifecycleFault: async (candidate) => {
            if (candidate !== stage) return;
            const error = new Error(`crash-again:${stage}`);
            error.simulateProcessCrash = true;
            throw error;
          }
        });
        await assert.rejects(
          crashingAgain.list({ projectId: PROJECT_ID, refresh: true }),
          new RegExp(`crash-again:${stage}`, 'u')
        );
      }

      const restarted = fixture.createService();
      const gallery = await restarted.list({ projectId: PROJECT_ID, refresh: true });
      if (stage === 'after_receipt_blob_verify') {
        assert.equal(gallery.assets[0].currentImageId, revision.childImageId);
        assert.equal((await restarted.listTrash({ projectId: PROJECT_ID })).entries.length, 0);
        assert.deepEqual(await readFile(fixture.primaryAbsolute), DERIVED_PNG);
      } else {
        assert.equal(gallery.assets[0].currentImageId, originalImageId);
        assert.equal((await restarted.listTrash({ projectId: PROJECT_ID })).entries.length, 1);
        assert.deepEqual(await readFile(fixture.primaryAbsolute), PRIMARY_PNG);
        await assert.rejects(access(revisionSource), { code: 'ENOENT' });
      }
      assert.equal(await readFile(receiptPath, 'utf8'), immutableReceipt);
    });
  }
});

test('ordinary backup namespace failure retracts and resets its journal for restart', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const originalImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
    .assets[0].currentImageId;
  const revision = await registerPrimaryRevision(
    fixture, originalImageId, 'ordinary-backup-retract', '2026-08-30T02:01:00.000Z'
  );
  await fixture.service.setCurrent({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    operationId: '3'.repeat(32)
  });
  const failing = fixture.createService({
    lifecycleFault: async (stage) => {
      if (stage === 'after_lifecycle_output_backup_target_identity_journaled') {
        throw new Error('ordinary-backup-publication-failure');
      }
    }
  });
  await assert.rejects(failing.deleteImages({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    scope: 'branch'
  }), /ordinary-backup-publication-failure/u);
  const recoverableJournal = JSON.parse(await readFile(join(
    fixture.root, '.ka', 'state', 'gallery', 'lifecycle-publication.v1.json'
  ), 'utf8'));
  assert.equal(recoverableJournal.output.phase, 'prepared');
  assert.equal(recoverableJournal.output.retraction, null);

  const restarted = fixture.createService();
  const gallery = await restarted.list({ projectId: PROJECT_ID, refresh: true });
  assert.equal(gallery.assets[0].currentImageId, originalImageId);
  assert.deepEqual(await readFile(fixture.primaryAbsolute), PRIMARY_PNG);
});

test('restart resets backup journal after a crash between retract and phase reset', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const originalImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
    .assets[0].currentImageId;
  const revision = await registerPrimaryRevision(
    fixture, originalImageId, 'backup-retract-reset-crash', '2026-08-30T02:01:00.000Z'
  );
  await fixture.service.setCurrent({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    operationId: '2'.repeat(32)
  });
  const crashing = fixture.createService({
    lifecycleFault: async (stage) => {
      if (stage === 'after_lifecycle_output_backup_target_identity_journaled') {
        throw new Error('ordinary-backup-trigger-retract');
      }
      if (stage === 'after_lifecycle_output_backup_retract_before_reset') {
        const error = new Error('crash:backup-retract-before-reset');
        error.simulateProcessCrash = true;
        throw error;
      }
    }
  });
  await assert.rejects(crashing.deleteImages({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    scope: 'branch'
  }), /backup-retract-before-reset/u);

  const gallery = await fixture.createService().list({ projectId: PROJECT_ID, refresh: true });
  assert.equal(gallery.assets[0].currentImageId, originalImageId);
  assert.deepEqual(await readFile(fixture.primaryAbsolute), PRIMARY_PNG);
});

test('backup retraction replays both journaled restore crash windows', async (t) => {
  for (const crashStage of [
    'after_lifecycle_output_retract_restore_journal',
    'after_lifecycle_output_retract_restore'
  ]) {
    await t.test(crashStage, async (context) => {
      const fixture = await makeProject();
      context.after(() => rm(fixture.root, { recursive: true, force: true }));
      const originalImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
        .assets[0].currentImageId;
      const revision = await registerPrimaryRevision(
        fixture,
        originalImageId,
        `backup-restore-${crashStage}`,
        '2026-08-30T02:01:00.000Z'
      );
      await fixture.service.setCurrent({
        projectId: PROJECT_ID,
        imageId: revision.childImageId,
        operationId: crashStage.endsWith('journal') ? '8'.repeat(32) : '9'.repeat(32)
      });
      const crashing = fixture.createService({
        lifecycleFault: async (stage) => {
          if (stage === 'after_lifecycle_output_backup_target_identity_journaled') {
            throw new Error('ordinary:backup-restore-trigger');
          }
          if (stage !== crashStage) return;
          const error = new Error(`crash:${crashStage}`);
          error.simulateProcessCrash = true;
          throw error;
        }
      });
      await assert.rejects(crashing.deleteImages({
        projectId: PROJECT_ID,
        imageId: revision.childImageId,
        scope: 'branch'
      }), new RegExp(`crash:${crashStage}`, 'u'));

      const journal = JSON.parse(await readFile(join(
        fixture.root, '.ka', 'state', 'gallery', 'lifecycle-publication.v1.json'
      ), 'utf8'));
      assert.equal(journal.output.retraction.kind, 'backup');
      assert.equal(journal.output.retraction.phase, 'restoring');
      assert.equal(journal.output.retraction.restorePath, PRIMARY_PATH);

      const gallery = await fixture.createService().list({ projectId: PROJECT_ID, refresh: true });
      assert.equal(gallery.assets[0].currentImageId, originalImageId);
      assert.deepEqual(await readFile(fixture.primaryAbsolute), PRIMARY_PNG);
    });
  }
});

test('backup retraction preserves a recreated public namespace and converges as unowned', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const originalImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
    .assets[0].currentImageId;
  const revision = await registerPrimaryRevision(
    fixture, originalImageId, 'backup-retract-public-recreated', '2026-08-30T02:01:00.000Z'
  );
  await fixture.service.setCurrent({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    operationId: 'a'.repeat(32)
  });
  let retractPath;
  let externalIdentity;
  const crashing = fixture.createService({
    lifecycleFault: async (stage) => {
      if (stage === 'after_lifecycle_output_backup_target_identity_journaled') {
        throw new Error('ordinary:backup-retract-public-recreated');
      }
      if (stage !== 'after_lifecycle_output_retract_restore_journal') return;
      const journal = JSON.parse(await readFile(join(
        fixture.root, '.ka', 'state', 'gallery', 'lifecycle-publication.v1.json'
      ), 'utf8'));
      retractPath = join(fixture.root, ...journal.output.retraction.retractPath.split('/'));
      await writeFile(fixture.primaryAbsolute, PRIMARY_PNG);
      externalIdentity = await lstat(fixture.primaryAbsolute);
      const error = new Error('crash:backup-retract-public-recreated');
      error.simulateProcessCrash = true;
      throw error;
    }
  });
  await assert.rejects(crashing.deleteImages({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    scope: 'branch'
  }), /crash:backup-retract-public-recreated/u);

  const restarted = fixture.createService();
  const recovered = await restarted.list({ projectId: PROJECT_ID, refresh: true });
  assert.equal(recovered.assets[0].currentImageId, originalImageId);
  const retained = await lstat(fixture.primaryAbsolute);
  assert.equal(retained.dev, externalIdentity.dev);
  assert.equal(retained.ino, externalIdentity.ino);
  assert.deepEqual(await readFile(fixture.primaryAbsolute), PRIMARY_PNG);
  await assert.rejects(access(retractPath), { code: 'ENOENT' });
  const currentState = JSON.parse(await readFile(join(
    fixture.root, '.ka', 'state', 'gallery', 'current.json'
  ), 'utf8'));
  const groupId = currentState.primaryGroupByAsset[ASSET_KEY];
  assert.equal(currentState.outputIdentityByGroup[groupId], undefined);
  assert.equal(currentState.unownedOutputByGroup[groupId], originalImageId);
});

test('restored external backup abandons publication and converges after restart', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const originalImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
    .assets[0].currentImageId;
  const revision = await registerPrimaryRevision(
    fixture, originalImageId, 'external-backup-abandon', '2026-08-30T02:01:00.000Z'
  );
  await fixture.service.setCurrent({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    operationId: '6'.repeat(32)
  });
  let backupPath;
  const external = Buffer.from('external lifecycle backup');
  const failing = fixture.createService({
    lifecycleFault: async (stage) => {
      if (stage !== 'after_lifecycle_output_backup_target_identity_journaled') return;
      const journal = JSON.parse(await readFile(join(
        fixture.root, '.ka', 'state', 'gallery', 'lifecycle-publication.v1.json'
      ), 'utf8'));
      backupPath = join(fixture.root, ...journal.output.backupPath.split('/'));
      await rm(backupPath);
      await writeFile(backupPath, external);
      throw new Error('ordinary:external-backup-abandon');
    }
  });
  await assert.rejects(failing.deleteImages({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    scope: 'branch'
  }), /external-backup-abandon/u);

  const gallery = await fixture.createService().list({ projectId: PROJECT_ID, refresh: true });
  assert.equal(gallery.assets[0].currentImageId, originalImageId);
  assert.deepEqual(await readFile(fixture.primaryAbsolute), PRIMARY_PNG);
  assert.deepEqual(await readFile(backupPath), external);
  await assert.rejects(access(join(
    fixture.root, '.ka', 'state', 'gallery', 'lifecycle-publication.v1.json'
  )), { code: 'ENOENT' });
});

test('lifecycle output retraction replays every deterministic journal phase', async (t) => {
  for (const crashStage of [
    'after_lifecycle_output_retract_journal',
    'after_lifecycle_output_retract_acquire_move_unjournaled',
    'after_lifecycle_output_retract_move',
    'after_lifecycle_output_retract_delete'
  ]) {
    await t.test(crashStage, async (context) => {
      const fixture = await makeProject();
      context.after(() => rm(fixture.root, { recursive: true, force: true }));
      const originalImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
        .assets[0].currentImageId;
      const revision = await registerPrimaryRevision(
        fixture,
        originalImageId,
        `output-retract-${crashStage}`,
        '2026-08-30T02:01:00.000Z'
      );
      await fixture.service.setCurrent({
        projectId: PROJECT_ID,
        imageId: revision.childImageId,
        operationId: crashStage.endsWith('journal')
          ? 'a'.repeat(32)
          : crashStage.endsWith('move') ? 'b'.repeat(32) : 'c'.repeat(32)
      });
      const crashing = fixture.createService({
        lifecycleFault: async (stage) => {
          if (stage === 'after_lifecycle_output_target_identity_journaled') {
            throw new Error('trigger:output-retraction');
          }
          if (stage !== crashStage) return;
          const error = new Error(`crash:${crashStage}`);
          error.simulateProcessCrash = true;
          throw error;
        }
      });
      await assert.rejects(crashing.deleteImages({
        projectId: PROJECT_ID,
        imageId: revision.childImageId,
        scope: 'branch'
      }), new RegExp(`crash:${crashStage}`, 'u'));

      const journal = JSON.parse(await readFile(join(
        fixture.root, '.ka', 'state', 'gallery', 'lifecycle-publication.v1.json'
      ), 'utf8'));
      assert.equal(journal.output.retraction.kind, 'output');
      assert.equal(
        journal.output.retraction.phase,
        crashStage === 'after_lifecycle_output_retract_journal'
          ? 'prepared'
          : crashStage === 'after_lifecycle_output_retract_acquire_move_unjournaled'
            ? 'acquiring'
            : 'moved'
      );
      assert.deepEqual(journal.output.retraction.identity, journal.output.publishedIdentity);
      assert.equal(
        journal.output.retraction.movedIdentity === null,
        ['after_lifecycle_output_retract_journal',
          'after_lifecycle_output_retract_acquire_move_unjournaled'].includes(crashStage)
      );
      assert.match(journal.output.retraction.retractPath, /\.gallery-lifecycle\.retract$/u);
      const retractAbsolute = join(
        fixture.root, ...journal.output.retraction.retractPath.split('/')
      );
      if ([
        'after_lifecycle_output_retract_acquire_move_unjournaled',
        'after_lifecycle_output_retract_move'
      ].includes(crashStage)) {
        await access(retractAbsolute);
      } else {
        await assert.rejects(access(retractAbsolute), { code: 'ENOENT' });
      }

      const restarted = fixture.createService();
      const gallery = await restarted.list({ projectId: PROJECT_ID, refresh: true });
      assert.equal(gallery.assets[0].currentImageId, originalImageId);
      assert.deepEqual(await readFile(fixture.primaryAbsolute), PRIMARY_PNG);
      const names = await readdir(dirname(fixture.primaryAbsolute));
      assert.equal(names.some((name) => name.endsWith('.gallery-lifecycle.retract')), false);
    });
  }
});

test('retraction restores a private replacement publicly and converges after restart', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const originalImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
    .assets[0].currentImageId;
  const revision = await registerPrimaryRevision(
    fixture, originalImageId, 'retract-private-replacement', '2026-08-30T02:01:00.000Z'
  );
  await fixture.service.setCurrent({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    operationId: '7'.repeat(32)
  });
  const crashing = fixture.createService({
    lifecycleFault: async (stage) => {
      if (stage === 'after_lifecycle_output_target_identity_journaled') {
        throw new Error('trigger:retract-private-replacement');
      }
      if (stage !== 'after_lifecycle_output_retract_acquire_move_unjournaled') return;
      const error = new Error('crash:retract-private-acquire');
      error.simulateProcessCrash = true;
      throw error;
    }
  });
  await assert.rejects(crashing.deleteImages({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    scope: 'branch'
  }), /crash:retract-private-acquire/u);

  const journalPath = join(
    fixture.root, '.ka', 'state', 'gallery', 'lifecycle-publication.v1.json'
  );
  const journal = JSON.parse(await readFile(journalPath, 'utf8'));
  assert.equal(journal.output.retraction.phase, 'acquiring');
  const retractAbsolute = join(
    fixture.root, ...journal.output.retraction.retractPath.split('/')
  );
  const external = Buffer.from('external private retract replacement');
  await rm(retractAbsolute);
  await writeFile(retractAbsolute, external);

  const gallery = await fixture.createService().list({ projectId: PROJECT_ID, refresh: true });
  assert.equal(gallery.assets[0].currentImageId, originalImageId);
  assert.deepEqual(await readFile(fixture.primaryAbsolute), external);
  await assert.rejects(access(retractAbsolute), { code: 'ENOENT' });
  await assert.rejects(access(journalPath), { code: 'ENOENT' });
});

test('retraction replay accepts Windows tunneled birthtime for the exact moved file', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const originalImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
    .assets[0].currentImageId;
  const revision = await registerPrimaryRevision(
    fixture, originalImageId, 'retract-tunneled-birthtime', '2026-08-30T02:01:00.000Z'
  );
  await fixture.service.setCurrent({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    operationId: '8'.repeat(32)
  });
  const crashing = fixture.createService({
    lifecycleFault: async (stage) => {
      if (stage === 'after_lifecycle_output_target_identity_journaled') {
        throw new Error('trigger:retract-tunneled-birthtime');
      }
      if (stage !== 'after_lifecycle_output_retract_move') return;
      const error = new Error('crash:retract-tunneled-birthtime');
      error.simulateProcessCrash = true;
      throw error;
    }
  });
  await assert.rejects(crashing.deleteImages({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    scope: 'branch'
  }), /crash:retract-tunneled-birthtime/u);

  const journalPath = join(
    fixture.root, '.ka', 'state', 'gallery', 'lifecycle-publication.v1.json'
  );
  const journal = JSON.parse(await readFile(journalPath, 'utf8'));
  journal.output.retraction.identity.birthtimeMs += 1;
  await writeFile(journalPath, `${JSON.stringify(journal)}\n`, 'utf8');

  const gallery = await fixture.createService().list({ projectId: PROJECT_ID, refresh: true });
  assert.equal(gallery.assets[0].currentImageId, originalImageId);
  assert.deepEqual(await readFile(fixture.primaryAbsolute), PRIMARY_PNG);
});

test('retraction recovery preserves a public writer recreated while the exact retract is private', async (t) => {
  for (const [name, external] of [
    ['same-byte', PRIMARY_PNG],
    ['different-byte', DERIVED_PNG],
    ['invalid', Buffer.from('external invalid public delivery')]
  ]) {
    await t.test(name, async (context) => {
      const fixture = await makeProject();
      context.after(() => rm(fixture.root, { recursive: true, force: true }));
      const originalImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
        .assets[0].currentImageId;
      const revision = await registerPrimaryRevision(
        fixture,
        originalImageId,
        `retract-public-recreated-${name}`,
        '2026-08-30T02:01:00.000Z'
      );
      await fixture.service.setCurrent({
        projectId: PROJECT_ID,
        imageId: revision.childImageId,
        operationId: createHash('sha256').update(`retract-${name}`).digest('hex').slice(0, 32)
      });
      const crashing = fixture.createService({
        lifecycleFault: async (stage) => {
          if (stage === 'after_lifecycle_output_target_identity_journaled') {
            throw new Error(`trigger:retract-public-${name}`);
          }
          if (stage !== 'after_lifecycle_output_retract_acquire_move_unjournaled') return;
          const error = new Error(`crash:retract-public-${name}`);
          error.simulateProcessCrash = true;
          throw error;
        }
      });
      await assert.rejects(crashing.deleteImages({
        projectId: PROJECT_ID,
        imageId: revision.childImageId,
        scope: 'branch'
      }), new RegExp(`crash:retract-public-${name}`, 'u'));
      await writeFile(fixture.primaryAbsolute, external);
      const externalIdentity = await lstat(fixture.primaryAbsolute);

      const restarted = fixture.createService();
      const gallery = await restarted.list({ projectId: PROJECT_ID, refresh: true });
      assert.equal(gallery.assets[0].currentImageId, originalImageId);
      assert.deepEqual(await readFile(fixture.primaryAbsolute), external);
      const retained = await lstat(fixture.primaryAbsolute);
      assert.equal(retained.dev, externalIdentity.dev);
      assert.equal(retained.ino, externalIdentity.ino);
      const currentState = JSON.parse(await readFile(join(
        fixture.root, '.ka', 'state', 'gallery', 'current.json'
      ), 'utf8'));
      assert.equal(currentState.outputIdentityByGroup[revision.registered.groupId], undefined);
      assert.equal(currentState.unownedOutputByGroup[revision.registered.groupId], originalImageId);
      assert.equal((await readdir(dirname(fixture.primaryAbsolute)))
        .some((entry) => entry.endsWith('.gallery-lifecycle.retract')), false);
    });
  }
});

test('lifecycle retraction consumes nested owned-remove crash namespaces', async (t) => {
  for (const crashStage of [
    'after_owned_remove_acquire_move_unjournaled',
    'after_owned_remove_acquire_move',
  ]) {
    await t.test(crashStage, async (context) => {
      const fixture = await makeProject();
      context.after(() => rm(fixture.root, { recursive: true, force: true }));
      const originalImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
        .assets[0].currentImageId;
      const revision = await registerPrimaryRevision(
        fixture,
        originalImageId,
        `nested-retract-${crashStage}`,
        '2026-08-30T02:01:00.000Z'
      );
      await fixture.service.setCurrent({
        projectId: PROJECT_ID,
        imageId: revision.childImageId,
        operationId: crashStage.includes('acquire') ? 'e'.repeat(32) : 'f'.repeat(32)
      });
      let retracting = false;
      const crashing = fixture.createService({
        lifecycleFault: async (stage) => {
          if (stage === 'after_lifecycle_output_target_identity_journaled') {
            throw new Error('trigger:nested-output-retraction');
          }
          if (stage === 'after_lifecycle_output_retract_journal') {
            retracting = true;
            return;
          }
          if (!retracting || stage !== crashStage) return;
          const error = new Error(`crash:nested-${crashStage}`);
          error.simulateProcessCrash = true;
          throw error;
        }
      });
      await assert.rejects(crashing.deleteImages({
        projectId: PROJECT_ID,
        imageId: revision.childImageId,
        scope: 'branch'
      }), new RegExp(`crash:nested-${crashStage}`, 'u'));

      const restarted = fixture.createService();
      const gallery = await restarted.list({ projectId: PROJECT_ID, refresh: true });
      assert.equal(gallery.assets[0].currentImageId, originalImageId);
      assert.deepEqual(await readFile(fixture.primaryAbsolute), PRIMARY_PNG);
      const names = await readdir(dirname(fixture.primaryAbsolute));
      assert.equal(names.some((name) => name.includes('.gallery-owned-')), false);
      assert.equal(names.some((name) => name.endsWith('.gallery-lifecycle.retract')), false);
    });
  }
});

test('lifecycle retraction preserves a known external target and converges on restart', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const originalImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
    .assets[0].currentImageId;
  const revision = await registerPrimaryRevision(
    fixture, originalImageId, 'output-retract-external', '2026-08-30T02:01:00.000Z'
  );
  await fixture.service.setCurrent({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    operationId: 'd'.repeat(32)
  });
  let replacementInstalled = false;
  const crashing = fixture.createService({
    lifecycleFault: async (stage) => {
      if (stage === 'after_lifecycle_output_target_identity_journaled') {
        throw new Error('trigger:external-output-retraction');
      }
      if (stage === 'before_lifecycle_output_retract_move' && !replacementInstalled) {
        replacementInstalled = true;
        await rm(fixture.primaryAbsolute);
        await writeFile(fixture.primaryAbsolute, DERIVED_PNG);
      }
    }
  });
  await assert.rejects(crashing.deleteImages({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    scope: 'branch'
  }), /trigger:external-output-retraction/u);

  const journal = JSON.parse(await readFile(join(
    fixture.root, '.ka', 'state', 'gallery', 'lifecycle-publication.v1.json'
  ), 'utf8'));
  assert.equal(journal.output.phase, 'abandoning');
  assert.equal(journal.output.retraction, null);

  const restarted = fixture.createService();
  const gallery = await restarted.list({ projectId: PROJECT_ID, refresh: true });
  assert.equal(gallery.assets[0].currentImageId, originalImageId);
  assert.deepEqual(await readFile(fixture.primaryAbsolute), DERIVED_PNG);
  const names = await readdir(dirname(fixture.primaryAbsolute));
  assert.equal(names.some((name) => name.endsWith('.gallery-lifecycle.retract')), false);
});

test('restart completes asset restore after trash commit without changing derived purpose', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const primaryImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
    .assets[0].currentImageId;
  const primaryRevision = await registerPrimaryRevision(
    fixture, primaryImageId, 'restore-crash-primary-current', '2026-08-30T02:00:30.000Z'
  );
  await fixture.service.setCurrent({
    projectId: PROJECT_ID,
    imageId: primaryRevision.childImageId,
    operationId: '9'.repeat(32)
  });
  const first = await registerDerived(
    fixture, primaryRevision.childImageId, 'restore-crash-derived-first', 'derivation',
    '2026-08-30T02:01:00.000Z'
  );
  const second = await registerDerived(
    fixture, first.childImageId, 'restore-crash-derived-second', 'revision',
    '2026-08-30T02:02:00.000Z'
  );
  const deleted = await fixture.service.deleteImages({
    projectId: PROJECT_ID,
    imageId: primaryRevision.childImageId,
    scope: 'asset'
  });
  const crashing = fixture.createService({
    lifecycleFault: async (stage) => {
      if (stage !== 'after_restore_trash_persist') return;
      const error = new Error('crash:restore-after-trash');
      error.simulateProcessCrash = true;
      throw error;
    }
  });
  await assert.rejects(crashing.restoreTrash({
    projectId: PROJECT_ID,
    deletionId: deleted.deletionId
  }), /crash:restore-after-trash/u);

  const restarted = fixture.createService();
  const groups = await restarted.listImageGroups({ projectId: PROJECT_ID, assetId: ASSET_ID });
  const primary = groups.groups.find((group) => group.groupType === 'primary');
  const derived = groups.groups.find((group) => group.groupType === 'derived');
  assert.equal(primary.currentVersionId, primaryRevision.childImageId);
  assert.equal(derived.currentVersionId, second.childImageId);
  assert.equal(derived.purpose, 'turnaround');
  assert.notEqual(derived.groupId, primary.groupId);
  assert.deepEqual(await readFile(fixture.primaryAbsolute), DERIVED_PNG);
  assert.equal((await restarted.listTrash({ projectId: PROJECT_ID })).entries.length, 0);
});

test('restore crash keeps a surviving derived current and restores the deleted leaf as history', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const primaryImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
    .assets[0].currentImageId;
  const first = await registerDerived(
    fixture, primaryImageId, 'restore-current-first', 'derivation', '2026-08-30T02:01:00.000Z'
  );
  const second = await registerDerived(
    fixture, first.childImageId, 'restore-current-second', 'revision', '2026-08-30T02:02:00.000Z'
  );
  const deleted = await fixture.service.deleteImages({
    projectId: PROJECT_ID,
    imageId: second.childImageId,
    scope: 'branch'
  });
  const beforeRestore = await fixture.service.getImageGroup({
    projectId: PROJECT_ID,
    groupId: second.registered.groupId
  });
  assert.equal(beforeRestore.currentVersionId, first.childImageId);

  const crashing = fixture.createService({
    lifecycleFault: async (stage) => {
      if (stage !== 'after_restore_trash_persist') return;
      const error = new Error('crash:restore-derived-current');
      error.simulateProcessCrash = true;
      throw error;
    }
  });
  await assert.rejects(crashing.restoreTrash({
    projectId: PROJECT_ID,
    deletionId: deleted.deletionId
  }), /crash:restore-derived-current/u);

  const restarted = fixture.createService();
  const restored = await restarted.getImageGroup({
    projectId: PROJECT_ID,
    groupId: second.registered.groupId
  });
  assert.equal(restored.currentVersionId, first.childImageId);
  assert.deepEqual(restored.historyVersions.map((version) => version.imageId), [second.childImageId]);
});

test('restoring an ordinary declared-current version into a surviving primary group keeps history',
  async (t) => {
    for (const recoveryMode of ['normal', 'after_restore_trash_persist']) {
      await t.test(recoveryMode, async (context) => {
        const fixture = await makeProject();
        context.after(() => rm(fixture.root, { recursive: true, force: true }));
        const originalImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
          .assets[0].currentImageId;
        const ordinaryImageId = imageId(`ordinary-restore-history-${recoveryMode}`);
        const ordinaryPath = `输出/资产图/返修/角色/${ASSET_ID}/${ordinaryImageId}.png`;
        await writePng(fixture.root, ordinaryPath, PRIMARY_PNG);
        const ordinary = await fixture.service.registerReceipt({
          projectId: PROJECT_ID,
          receipt: {
            version: 1,
            imageId: ordinaryImageId,
            assetKey: ASSET_KEY,
            assetId: ASSET_ID,
            assetName: ASSET_NAME,
            assetType: 'characters',
            parentImageId: null,
            backend: 'builtin',
            status: 'current',
            outputPath: ordinaryPath,
            usedPrompt: '未来 ordinary generation 不得在恢复时夺回 current',
            promptSource: 'exact',
            revisionInstruction: '',
            inputFingerprint: sha256(Buffer.from(ordinaryImageId)),
            file: {
              sha256: sha256(PRIMARY_PNG),
              size: PRIMARY_PNG.length,
              width: 1,
              height: 1
            },
            createdAt: '2036-08-30T02:05:00.000Z'
          }
        });
        const selected = await registerPrimaryRevision(
          fixture,
          originalImageId,
          `surviving-primary-current-${recoveryMode}`,
          '2026-08-30T02:01:00.000Z'
        );
        await fixture.service.setCurrent({
          projectId: PROJECT_ID,
          imageId: selected.childImageId,
          operationId: recoveryMode === 'normal' ? 'a'.repeat(32) : 'b'.repeat(32)
        });
        const deleted = await fixture.service.deleteImages({
          projectId: PROJECT_ID,
          imageId: ordinary.imageId,
          scope: 'branch'
        });

        if (recoveryMode === 'normal') {
          await fixture.service.restoreTrash({
            projectId: PROJECT_ID,
            deletionId: deleted.deletionId
          });
        } else {
          const crashing = fixture.createService({
            lifecycleFault: async (stage) => {
              if (stage !== 'after_restore_trash_persist') return;
              const error = new Error('crash:ordinary-primary-restore-history');
              error.simulateProcessCrash = true;
              throw error;
            }
          });
          await assert.rejects(crashing.restoreTrash({
            projectId: PROJECT_ID,
            deletionId: deleted.deletionId
          }), /crash:ordinary-primary-restore-history/u);
        }

        const restarted = fixture.createService();
        const group = await restarted.getImageGroup({
          projectId: PROJECT_ID,
          groupId: selected.registered.groupId
        });
        assert.equal(group.currentVersionId, selected.childImageId);
        assert.equal(group.historyVersions.some((version) => version.imageId === ordinary.imageId), true);
        assert.deepEqual(await readFile(fixture.primaryAbsolute), DERIVED_PNG);
      });
    }
  });

test('legacy trash without version identities fails closed instead of advancing derived current', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const primaryImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
    .assets[0].currentImageId;
  const derived = await registerDerived(
    fixture, primaryImageId, 'legacy-trash-derived', 'derivation',
    '2026-08-30T02:01:00.000Z'
  );
  const deleted = await fixture.service.deleteImages({
    projectId: PROJECT_ID,
    imageId: derived.childImageId,
    scope: 'branch'
  });
  const trashPath = join(fixture.root, '.ka', 'state', 'gallery', 'trash-state.v1.json');
  const trash = JSON.parse(await readFile(trashPath, 'utf8'));
  delete trash.entries[0].versions;
  await writeJson(trashPath, trash);

  const restarted = fixture.createService();
  const [legacyEntry] = (await restarted.listTrash({ projectId: PROJECT_ID })).entries;
  assert.equal(legacyEntry.canRestore, false);
  assert.deepEqual(legacyEntry.versions, []);
  await assert.rejects(restarted.restoreTrash({
    projectId: PROJECT_ID,
    deletionId: deleted.deletionId
  }), { code: 'GALLERY_TRASH_NOT_RESTORABLE' });
});

test('restore fails closed when trash group, purpose, or source lineage disagrees with the receipt', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const primaryImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
    .assets[0].currentImageId;
  const derived = await registerDerived(
    fixture, primaryImageId, 'tampered-trash-derived', 'derivation',
    '2026-08-30T02:01:00.000Z'
  );
  const deleted = await fixture.service.deleteImages({
    projectId: PROJECT_ID,
    imageId: derived.childImageId,
    scope: 'branch'
  });
  const trashPath = join(fixture.root, '.ka', 'state', 'gallery', 'trash-state.v1.json');
  const state = JSON.parse(await readFile(trashPath, 'utf8'));
  state.entries[0].versions[0].groupId = `grp-${'f'.repeat(64)}`;
  state.entries[0].versions[0].purpose = 'primary';
  await writeJson(trashPath, state);
  const restarted = fixture.createService();

  await assert.rejects(restarted.restoreTrash({
    projectId: PROJECT_ID,
    deletionId: deleted.deletionId
  }), { code: 'GALLERY_TRASH_IDENTITY_CONFLICT' });
  assert.equal((await restarted.list({ projectId: PROJECT_ID })).assets[0].currentImageId,
    primaryImageId);
  assert.deepEqual(await readFile(fixture.primaryAbsolute), PRIMARY_PNG);
});

test('restore rejects relationally inconsistent trash current and output ownership state', async (t) => {
  const cases = [
    {
      name: 'same-group previous current disagrees with wasCurrent',
      mutate: ({ entry, groupId, originalImageId }) => {
        entry.previousCurrentByGroup[groupId] = originalImageId;
      }
    },
    {
      name: 'asset-level previous current disagrees with the primary group current',
      mutate: ({ entry, originalImageId }) => {
        entry.previousCurrentImageId = originalImageId;
      }
    },
    {
      name: 'entry asset identity disagrees with every version',
      mutate: ({ entry }) => {
        entry.assetKey = SECOND_ASSET_KEY;
      }
    },
    {
      name: 'derived group is presented as a primary delivery output',
      derived: true,
      mutate: ({ entry, derivedGroupId }) => {
        entry.outputByGroup[derivedGroupId] = PRIMARY_PATH;
      }
    },
    {
      name: 'output owner image disagrees with deletion-time current',
      mutate: ({ entry, groupId, originalImageId }) => {
        entry.outputOwnershipByGroup[groupId].imageId = originalImageId;
      }
    }
  ];
  for (const candidate of cases) {
    await t.test(candidate.name, async (context) => {
      const fixture = await makeProject();
      context.after(() => rm(fixture.root, { recursive: true, force: true }));
      const originalImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
        .assets[0].currentImageId;
      const revision = await registerPrimaryRevision(
        fixture,
        originalImageId,
        `trash-relations-${candidate.name}`,
        '2026-08-30T02:01:00.000Z'
      );
      await fixture.service.setCurrent({
        projectId: PROJECT_ID,
        imageId: revision.childImageId,
        operationId: createHash('sha256').update(candidate.name).digest('hex').slice(0, 32)
      });
      const derived = candidate.derived
        ? await registerDerived(
          fixture,
          revision.childImageId,
          `trash-relations-derived-${candidate.name}`,
          'derivation',
          '2026-08-30T02:02:00.000Z'
        )
        : null;
      const deleted = await fixture.service.deleteImages({
        projectId: PROJECT_ID,
        imageId: revision.childImageId,
        scope: 'asset'
      });
      const trashPath = join(fixture.root, '.ka', 'state', 'gallery', 'trash-state.v1.json');
      const state = JSON.parse(await readFile(trashPath, 'utf8'));
      const entry = state.entries.find((item) => item.deletionId === deleted.deletionId);
      candidate.mutate({
        entry,
        groupId: revision.registered.groupId,
        originalImageId,
        derivedGroupId: derived?.registered.groupId ?? null
      });
      await writeJson(trashPath, state);

      await assert.rejects(fixture.createService().restoreTrash({
        projectId: PROJECT_ID,
        deletionId: deleted.deletionId
      }), (error) => ['GALLERY_TRASH_STATE_INVALID', 'GALLERY_TRASH_IDENTITY_CONFLICT']
        .includes(error?.code));
    });
  }
});

test('active trash freezes a bound external image asset and group identity until restore', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  await fixture.service.list({ projectId: PROJECT_ID });
  const importId = '1234567890abcdef1234567890abcdef';
  const stagedPath = '.ka/state/gallery/import-staging/trash-binding.png';
  await writePng(fixture.root, stagedPath, DERIVED_PNG);
  const target = {
    assetKey: ASSET_KEY,
    assetType: 'characters',
    assetId: ASSET_ID,
    assetName: ASSET_NAME
  };
  const imported = await fixture.service.importExternalImage({
    projectId: PROJECT_ID,
    importId,
    sourceName: 'trash-binding.png',
    normalizedSourcePath: stagedPath
  });
  await fixture.service.bindExternalAsset({
    projectId: PROJECT_ID,
    externalAssetId: `external-${importId}`,
    target
  });
  const bound = await fixture.service.getImageGroup({
    projectId: PROJECT_ID,
    groupId: (await fixture.service.listImageGroups({
      projectId: PROJECT_ID,
      assetId: ASSET_ID
    })).groups.find((group) => group.groupType === 'primary').groupId
  });
  assert.equal(bound.historyVersions.some((item) => item.imageId === imported.imageId), true);
  const deleted = await fixture.service.deleteImages({
    projectId: PROJECT_ID,
    imageId: imported.imageId,
    scope: 'branch'
  });

  await assert.rejects(fixture.service.unbindExternalAsset({
    projectId: PROJECT_ID,
    externalAssetId: `external-${importId}`
  }), { code: 'GALLERY_IMAGE_IN_TRASH' });
  await assert.rejects(fixture.service.bindExternalAsset({
    projectId: PROJECT_ID,
    externalAssetId: `external-${importId}`,
    target: {
      assetKey: SECOND_ASSET_KEY,
      assetType: 'characters',
      assetId: SECOND_ASSET_ID,
      assetName: SECOND_ASSET_NAME
    }
  }), { code: 'GALLERY_IMAGE_IN_TRASH' });
  await assert.rejects(fixture.service.importExternalImage({
    projectId: PROJECT_ID,
    importId,
    sourceName: 'trash-binding.png',
    normalizedSourcePath: stagedPath,
    target: {
      assetKey: SECOND_ASSET_KEY,
      assetType: 'characters',
      assetId: SECOND_ASSET_ID,
      assetName: SECOND_ASSET_NAME
    }
  }), { code: 'GALLERY_IMAGE_IN_TRASH' });

  await fixture.service.restoreTrash({
    projectId: PROJECT_ID,
    deletionId: deleted.deletionId
  });
  const restored = await fixture.service.listImageGroups({
    projectId: PROJECT_ID,
    assetId: ASSET_ID
  });
  const primarySummary = restored.groups.find((group) => group.groupType === 'primary');
  const primary = await fixture.service.getImageGroup({
    projectId: PROJECT_ID,
    groupId: primarySummary.groupId
  });
  assert.equal(primary.historyVersions.some((item) => item.imageId === imported.imageId), true);
  assert.equal((await fixture.service.list({ projectId: PROJECT_ID })).assets
    .some((asset) => asset.assetId === `external-${importId}`), false);
});

test('a primary group keeps its durable stable output path without its original source receipt', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const originalImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
    .assets[0].currentImageId;
  const importId = 'abcdef1234567890abcdef1234567890';
  const stagedPath = '.ka/state/gallery/import-staging/stable-output-binding.png';
  await writePng(fixture.root, stagedPath, DERIVED_PNG);
  const imported = await fixture.service.importExternalImage({
    projectId: PROJECT_ID,
    importId,
    sourceName: 'stable-output-binding.png',
    normalizedSourcePath: stagedPath
  });
  await fixture.service.bindExternalAsset({
    projectId: PROJECT_ID,
    externalAssetId: `external-${importId}`,
    target: {
      assetKey: ASSET_KEY,
      assetType: 'characters',
      assetId: ASSET_ID,
      assetName: ASSET_NAME
    }
  });
  const groupId = (await fixture.service.listImageGroups({
    projectId: PROJECT_ID,
    assetId: ASSET_ID
  })).groups.find((group) => group.groupType === 'primary').groupId;
  await fixture.service.setCurrent({
    projectId: PROJECT_ID,
    imageId: imported.imageId,
    operationId: 'd'.repeat(32)
  });
  const deleted = await fixture.service.deleteImages({
    projectId: PROJECT_ID,
    imageId: originalImageId,
    scope: 'branch'
  });

  let currentState = JSON.parse(await readFile(join(
    fixture.root, '.ka', 'state', 'gallery', 'current.json'
  ), 'utf8'));
  assert.equal(currentState.outputByGroup[groupId], PRIMARY_PATH);
  assert.equal(currentState.currentByGroup[groupId], imported.imageId);
  assert.deepEqual(await readFile(fixture.primaryAbsolute), DERIVED_PNG);
  const cacheOnly = fixture.createService({
    loadReceipts: async () => {
      throw new Error('durable stable output state was rejected by the stored index');
    }
  });
  assert.equal((await cacheOnly.list({ projectId: PROJECT_ID }))
    .assets[0].currentImageId, imported.imageId);

  await fixture.createService().restoreTrash({
    projectId: PROJECT_ID,
    deletionId: deleted.deletionId
  });
  currentState = JSON.parse(await readFile(join(
    fixture.root, '.ka', 'state', 'gallery', 'current.json'
  ), 'utf8'));
  assert.equal(currentState.outputByGroup[groupId], PRIMARY_PATH);
  assert.equal(currentState.currentByGroup[groupId], imported.imageId);
  await fixture.createService().setCurrent({
    projectId: PROJECT_ID,
    imageId: originalImageId,
    operationId: 'e'.repeat(32)
  });
  assert.deepEqual(await readFile(fixture.primaryAbsolute), PRIMARY_PNG);
});

test('stable primary output ownership rejects primary and derived source conflicts before receipt', async (t) => {
  const cases = [
    {
      name: 'another primary group',
      receipt: (parentImageId, candidateImageId) => ({
        version: 1,
        imageId: candidateImageId,
        assetKey: SECOND_ASSET_KEY,
        assetId: SECOND_ASSET_ID,
        assetName: SECOND_ASSET_NAME,
        assetType: 'characters',
        parentImageId: null,
        backend: 'builtin',
        status: 'current',
        outputPath: PRIMARY_PATH,
        usedPrompt: '冲突主图',
        promptSource: 'exact',
        revisionInstruction: '',
        inputFingerprint: sha256(Buffer.from(candidateImageId)),
        file: {
          sha256: sha256(PRIMARY_PNG),
          size: PRIMARY_PNG.length,
          width: 1,
          height: 1
        },
        createdAt: '2026-08-30T02:05:00.000Z'
      })
    },
    {
      name: 'a derived group',
      receipt: (parentImageId, candidateImageId) => ({
        ...derivedReceipt({
          parentImageId,
          childImageId: candidateImageId,
          originKind: 'derivation',
          createdAt: '2026-08-30T02:05:00.000Z'
        }),
        source: {
          path: PRIMARY_PATH,
          size: PRIMARY_PNG.length,
          sha256: sha256(PRIMARY_PNG),
          width: 1,
          height: 1
        }
      })
    }
  ];
  for (const candidate of cases) {
    await t.test(candidate.name, async (context) => {
      const fixture = await makeProject();
      context.after(() => rm(fixture.root, { recursive: true, force: true }));
      const parentImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
        .assets[0].currentImageId;
      const candidateImageId = imageId(`stable-output-conflict-${candidate.name}`);
      await assert.rejects(fixture.service.registerReceipt({
        projectId: PROJECT_ID,
        receipt: candidate.receipt(parentImageId, candidateImageId)
      }), { code: 'GALLERY_OUTPUT_PATH_CONFLICT' });
      await assert.rejects(access(join(
        fixture.root,
        '.ka',
        'state',
        'gallery',
        'receipts',
        `${candidateImageId}.json`
      )), { code: 'ENOENT' });
    });
  }
});

test('historical alias coverage never transfers a stable path across assets', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const historicalImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
    .assets[0].currentImageId;
  const historicalReceiptPath = join(
    fixture.root, '.ka', 'state', 'gallery', 'receipts', `${historicalImageId}.json`
  );
  const historicalReceipt = JSON.parse(await readFile(historicalReceiptPath, 'utf8'));
  historicalReceipt.originKind = 'historical_import';
  await writeJson(historicalReceiptPath, historicalReceipt);
  const candidateImageId = imageId('cross-asset-historical-alias-takeover');

  await assert.rejects(fixture.createService().registerReceipt({
    projectId: PROJECT_ID,
    receipt: {
      version: 1,
      imageId: candidateImageId,
      assetKey: SECOND_ASSET_KEY,
      assetId: SECOND_ASSET_ID,
      assetName: SECOND_ASSET_NAME,
      assetType: 'characters',
      parentImageId: null,
      backend: 'builtin',
      status: 'current',
      outputPath: PRIMARY_PATH,
      usedPrompt: '不得跨资产接管历史别名',
      promptSource: 'exact',
      revisionInstruction: '',
      inputFingerprint: sha256(Buffer.from(candidateImageId)),
      file: {
        sha256: sha256(PRIMARY_PNG),
        size: PRIMARY_PNG.length,
        width: 1,
        height: 1
      },
      createdAt: '2026-08-30T02:05:00.000Z'
    }
  }), { code: 'GALLERY_OUTPUT_PATH_CONFLICT' });
  await assert.rejects(access(join(
    fixture.root,
    '.ka',
    'state',
    'gallery',
    'receipts',
    `${candidateImageId}.json`
  )), { code: 'ENOENT' });
});

test('primary registration rejects an existing derived source before storing its receipt', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const primaryImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
    .assets[0].currentImageId;
  const derived = await registerDerived(
    fixture,
    primaryImageId,
    'derived-source-owned-before-primary-registration',
    'derivation',
    '2026-08-30T02:01:00.000Z'
  );
  const derivedSourcePath = `输出/资产图/返修/角色/${ASSET_ID}/${derived.childImageId}.png`;
  const candidateImageId = imageId('primary-over-existing-derived-source');

  await assert.rejects(fixture.service.registerReceipt({
    projectId: PROJECT_ID,
    receipt: {
      version: 1,
      imageId: candidateImageId,
      assetKey: SECOND_ASSET_KEY,
      assetId: SECOND_ASSET_ID,
      assetName: SECOND_ASSET_NAME,
      assetType: 'characters',
      parentImageId: null,
      backend: 'builtin',
      status: 'current',
      outputPath: derivedSourcePath,
      usedPrompt: '主图路径不得接管衍生 source',
      promptSource: 'exact',
      revisionInstruction: '',
      inputFingerprint: sha256(Buffer.from(candidateImageId)),
      file: {
        sha256: sha256(DERIVED_PNG),
        size: DERIVED_PNG.length,
        width: 1,
        height: 1
      },
      createdAt: '2026-08-30T02:05:00.000Z'
    }
  }), { code: 'GALLERY_OUTPUT_PATH_CONFLICT' });
  await assert.rejects(access(join(
    fixture.root,
    '.ka',
    'state',
    'gallery',
    'receipts',
    `${candidateImageId}.json`
  )), { code: 'ENOENT' });
});

test('active trash suppresses a stored historical alias covered by the deleted formal receipt', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  await fixture.service.list({ projectId: PROJECT_ID });
  const formalImageId = imageId('formal-receipt-with-stored-historical-alias');
  const outputPath = '输出/资产图/角色/CHAR-NEW-LIFECYCLE_回收身份.png';
  await writePng(fixture.root, outputPath, DERIVED_PNG);
  await fixture.service.list({ projectId: PROJECT_ID, refresh: true });
  const request = {
    projectId: PROJECT_ID,
    receipt: {
      version: 1,
      imageId: formalImageId,
      assetKey: 'characters:CHAR-NEW-LIFECYCLE',
      assetId: 'CHAR-NEW-LIFECYCLE',
      assetName: '回收身份',
      assetType: 'characters',
      parentImageId: null,
      backend: 'builtin',
      status: 'current',
      outputPath,
      usedPrompt: '正式普通出图',
      promptSource: 'exact',
      file: {
        sha256: sha256(DERIVED_PNG),
        size: DERIVED_PNG.length,
        width: 1,
        height: 1
      },
      createdAt: '2026-08-30T02:05:00.000Z'
    }
  };
  await fixture.service.registerReceipt(request);
  const receiptsPath = join(fixture.root, '.ka', 'state', 'gallery', 'receipts');
  const storedReceipts = await Promise.all((await readdir(receiptsPath))
    .filter((name) => name.endsWith('.json'))
    .map(async (name) => JSON.parse(await readFile(join(receiptsPath, name), 'utf8'))));
  const historicalAlias = storedReceipts.find((receipt) => (
    receipt.originKind === 'historical_import' && receipt.source.path === outputPath
  ));
  assert.ok(historicalAlias);
  const deleted = await fixture.service.deleteImages({
    projectId: PROJECT_ID,
    imageId: formalImageId,
    scope: 'asset'
  });

  const deletedGallery = await fixture.createService().list({
    projectId: PROJECT_ID,
    limit: 50,
    offset: 0,
    refresh: true
  });
  assert.equal(deletedGallery.assets.flatMap((asset) => asset.versions)
    .some((version) => [formalImageId, historicalAlias.imageId].includes(version.imageId)), false);

  await fixture.createService().restoreTrash({
    projectId: PROJECT_ID,
    deletionId: deleted.deletionId
  });
  const restoredGallery = await fixture.createService().list({
    projectId: PROJECT_ID,
    limit: 50,
    offset: 0,
    refresh: true
  });
  assert.equal(restoredGallery.assets.flatMap((asset) => asset.versions)
    .some((version) => version.imageId === formalImageId), true);
  assert.equal(restoredGallery.assets.flatMap((asset) => asset.versions)
    .some((version) => version.imageId === historicalAlias.imageId), false);
});

test('restore fails closed when another active primary group claimed its stable output path', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const originalImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
    .assets[0].currentImageId;
  const deleted = await fixture.service.deleteImages({
    projectId: PROJECT_ID,
    imageId: originalImageId,
    scope: 'asset'
  });
  await writePng(fixture.root, PRIMARY_PATH, PRIMARY_PNG);
  const replacementImageId = imageId('stable-output-reused-by-second-asset');
  await fixture.service.registerReceipt({
    projectId: PROJECT_ID,
    receipt: {
      version: 1,
      imageId: replacementImageId,
      assetKey: SECOND_ASSET_KEY,
      assetId: SECOND_ASSET_ID,
      assetName: SECOND_ASSET_NAME,
      assetType: 'characters',
      parentImageId: null,
      backend: 'builtin',
      status: 'current',
      outputPath: PRIMARY_PATH,
      usedPrompt: '回收站期间复用稳定路径',
      promptSource: 'exact',
      revisionInstruction: '',
      inputFingerprint: sha256(Buffer.from(replacementImageId)),
      file: {
        sha256: sha256(PRIMARY_PNG),
        size: PRIMARY_PNG.length,
        width: 1,
        height: 1
      },
      createdAt: '2026-08-30T02:05:00.000Z'
    }
  });

  await assert.rejects(fixture.service.restoreTrash({
    projectId: PROJECT_ID,
    deletionId: deleted.deletionId
  }), { code: 'GALLERY_OUTPUT_PATH_CONFLICT' });
  const restarted = fixture.createService();
  const gallery = await restarted.list({ projectId: PROJECT_ID, refresh: true });
  assert.equal(gallery.assets.some((asset) => asset.assetId === ASSET_ID), false);
  assert.equal(
    gallery.assets.find((asset) => asset.assetId === SECOND_ASSET_ID)?.currentImageId,
    replacementImageId
  );
  assert.equal((await restarted.listTrash({ projectId: PROJECT_ID })).entries.length, 1);
  assert.deepEqual(await readFile(fixture.primaryAbsolute), PRIMARY_PNG);
});

test('concurrent duplicate delete serializes to one trash fact and restart keeps restored derived history', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const primaryImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
    .assets[0].currentImageId;
  const first = await registerDerived(
    fixture, primaryImageId, 'concurrent-delete-first', 'derivation',
    '2026-08-30T02:01:00.000Z'
  );
  const second = await registerDerived(
    fixture, first.childImageId, 'concurrent-delete-second', 'revision',
    '2026-08-30T02:02:00.000Z'
  );
  const attempts = await Promise.allSettled([1, 2].map(() => fixture.service.deleteImages({
    projectId: PROJECT_ID,
    imageId: second.childImageId,
    scope: 'branch'
  })));
  assert.equal(attempts.filter((attempt) => attempt.status === 'fulfilled').length, 1);
  assert.equal(attempts.filter((attempt) => attempt.status === 'rejected').length, 1);
  const [entry] = (await fixture.service.listTrash({ projectId: PROJECT_ID })).entries;
  assert.deepEqual(entry.imageIds, [second.childImageId]);
  await fixture.service.restoreTrash({ projectId: PROJECT_ID, deletionId: entry.deletionId });

  const restarted = fixture.createService();
  await restarted.list({ projectId: PROJECT_ID, refresh: true });
  const detail = await restarted.getImageGroup({
    projectId: PROJECT_ID,
    groupId: second.registered.groupId
  });
  assert.equal(detail.currentVersionId, first.childImageId);
  assert.deepEqual(detail.historyVersions.map((version) => version.imageId), [second.childImageId]);
});

test('restart finishes asset-wide delete cleanup without reimporting the orphaned stable output', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const primaryImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
    .assets[0].currentImageId;
  const revision = await registerPrimaryRevision(
    fixture, primaryImageId, 'asset-delete-revised-current', '2026-08-30T02:01:00.000Z'
  );
  await fixture.service.setCurrent({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    operationId: '7'.repeat(32)
  });
  const crashing = fixture.createService({
    lifecycleFault: async (stage) => {
      if (stage !== 'after_group_persist') return;
      const error = new Error('crash:asset-delete-before-output-cleanup');
      error.simulateProcessCrash = true;
      throw error;
    }
  });
  await assert.rejects(crashing.deleteImages({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    scope: 'asset'
  }), /crash:asset-delete-before-output-cleanup/u);

  const restarted = fixture.createService();
  assert.equal((await restarted.list({ projectId: PROJECT_ID, refresh: true })).assets.length, 0);
  await assert.rejects(access(fixture.primaryAbsolute), { code: 'ENOENT' });
  assert.equal((await restarted.listTrash({ projectId: PROJECT_ID })).entries.length, 1);
});

test('restart consumes an exact output acquisition left by a delete crash', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const primaryImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
    .assets[0].currentImageId;
  const crashing = fixture.createService({
    lifecycleFault: async (stage) => {
      if (stage !== 'after_owned_remove_acquire_move_unjournaled') return;
      const error = new Error('crash:owned-output-acquisition');
      error.simulateProcessCrash = true;
      throw error;
    }
  });
  await assert.rejects(crashing.deleteImages({
    projectId: PROJECT_ID,
    imageId: primaryImageId,
    scope: 'asset'
  }), /crash:owned-output-acquisition/u);
  await assert.rejects(access(fixture.primaryAbsolute), { code: 'ENOENT' });

  const restarted = fixture.createService();
  assert.equal((await restarted.list({ projectId: PROJECT_ID, refresh: true })).assets.length, 0);
  const outputNames = await readdir(dirname(fixture.primaryAbsolute));
  assert.equal(outputNames.some((name) => name.includes('.gallery-owned-')), false);
});

test('restart consumes every journal-derived owned-remove acquisition phase', async (t) => {
  for (const stage of [
    'after_owned_remove_anchor_create',
    'after_owned_remove_acquire_move_unjournaled',
    'after_owned_remove_acquire_move'
  ]) {
    await t.test(stage, async (context) => {
      const fixture = await makeProject();
      context.after(() => rm(fixture.root, { recursive: true, force: true }));
      const currentImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
        .assets[0].currentImageId;
      const crashing = fixture.createService({
        lifecycleFault: async (candidate) => {
          if (candidate !== stage) return;
          const error = new Error(`crash:${stage}`);
          error.simulateProcessCrash = true;
          throw error;
        }
      });
      await assert.rejects(crashing.deleteImages({
        projectId: PROJECT_ID,
        imageId: currentImageId,
        scope: 'asset'
      }), new RegExp(`crash:${stage}`, 'u'));

      const restarted = fixture.createService();
      const gallery = await restarted.list({ projectId: PROJECT_ID, refresh: true });
      assert.deepEqual(gallery.assets, []);
      const names = await readdir(dirname(fixture.primaryAbsolute));
      assert.equal(names.some((name) => name.includes('.gallery-owned-')), false);
    });
  }
});

test('owned-remove recovery preserves a public writer recreated beside the exact acquisition', async (t) => {
  for (const [name, external] of [
    ['same-byte', PRIMARY_PNG],
    ['different-byte', DERIVED_PNG],
    ['invalid', Buffer.from('external invalid owned-remove delivery')]
  ]) {
    await t.test(name, async (context) => {
      const fixture = await makeProject();
      context.after(() => rm(fixture.root, { recursive: true, force: true }));
      const currentImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
        .assets[0].currentImageId;
      const crashing = fixture.createService({
        lifecycleFault: async (stage) => {
          if (stage !== 'after_owned_remove_acquire_move_unjournaled') return;
          const error = new Error(`crash:owned-remove-public-${name}`);
          error.simulateProcessCrash = true;
          throw error;
        }
      });
      await assert.rejects(crashing.deleteImages({
        projectId: PROJECT_ID,
        imageId: currentImageId,
        scope: 'asset'
      }), new RegExp(`crash:owned-remove-public-${name}`, 'u'));
      await writeFile(fixture.primaryAbsolute, external);
      const externalIdentity = await lstat(fixture.primaryAbsolute);

      const restarted = fixture.createService();
      assert.deepEqual(
        (await restarted.list({ projectId: PROJECT_ID, refresh: true })).assets,
        []
      );
      assert.deepEqual(await readFile(fixture.primaryAbsolute), external);
      const retained = await lstat(fixture.primaryAbsolute);
      assert.equal(retained.dev, externalIdentity.dev);
      assert.equal(retained.ino, externalIdentity.ino);
      const names = await readdir(dirname(fixture.primaryAbsolute));
      assert.equal(names.some((entry) => entry.includes('.gallery-owned-')), false);
    });
  }
});

test('recovery leaves externally replaced owned-remove namespaces untouched', async (t) => {
  for (const [stage, suffix, targetRemains] of [
    ['after_owned_remove_acquire_move', 'acquire', false]
  ]) {
    await t.test(stage, async (context) => {
      const fixture = await makeProject();
      context.after(() => rm(fixture.root, { recursive: true, force: true }));
      const currentImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
        .assets[0].currentImageId;
      const crashing = fixture.createService({
        lifecycleFault: async (candidate) => {
          if (candidate !== stage) return;
          const error = new Error(`crash:${stage}`);
          error.simulateProcessCrash = true;
          throw error;
        }
      });
      await assert.rejects(crashing.deleteImages({
        projectId: PROJECT_ID, imageId: currentImageId, scope: 'asset'
      }), new RegExp(`crash:${stage}`, 'u'));
      const journal = JSON.parse(await readFile(join(
        fixture.root, '.ka', 'state', 'gallery', 'lifecycle-publication.v1.json'
      ), 'utf8'));
      const ownership = Object.values(journal.outputOwnershipByGroup)[0];
      const token = createHash('sha256')
        .update(JSON.stringify(ownership.identity)).digest('hex').slice(0, 24);
      const privatePath = join(
        dirname(fixture.primaryAbsolute), `.${token}.gallery-owned-${suffix}`
      );
      const external = Buffer.from(`external-${suffix}`);
      await rm(privatePath);
      await writeFile(privatePath, external);

      await assert.rejects(
        fixture.createService().list({ projectId: PROJECT_ID, refresh: true }),
        { code: 'GALLERY_DELETE_OUTPUT_CONFLICT' }
      );
      assert.deepEqual(await readFile(privatePath), external);
      if (targetRemains) assert.deepEqual(await readFile(fixture.primaryAbsolute), PRIMARY_PNG);
      else await assert.rejects(access(fixture.primaryAbsolute), { code: 'ENOENT' });
    });
  }
});

test('same-process owned-remove mismatches stay in their private namespace', async (t) => {
  for (const [stage, suffix, replacement] of [
    ['after_owned_remove_acquire_move', 'acquire', null]
  ]) {
    await t.test(stage, async (context) => {
      const fixture = await makeProject();
      context.after(() => rm(fixture.root, { recursive: true, force: true }));
      const currentImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
        .assets[0].currentImageId;
      let privatePath;
      const external = replacement ?? Buffer.from(`same-process-external-${suffix}`);
      const failing = fixture.createService({
        lifecycleFault: async (candidate) => {
          if (candidate !== stage) return;
          const journal = JSON.parse(await readFile(join(
            fixture.root, '.ka', 'state', 'gallery', 'lifecycle-publication.v1.json'
          ), 'utf8'));
          const ownership = Object.values(journal.outputOwnershipByGroup)[0];
          const token = createHash('sha256')
            .update(JSON.stringify(ownership.identity)).digest('hex').slice(0, 24);
          privatePath = join(
            dirname(fixture.primaryAbsolute), `.${token}.gallery-owned-${suffix}`
          );
          await rm(privatePath);
          await writeFile(privatePath, external);
        }
      });

      await assert.rejects(
        failing.deleteImages({
          projectId: PROJECT_ID, imageId: currentImageId, scope: 'asset'
        }),
        (error) => ['GALLERY_DELETE_OUTPUT_CONFLICT', 'INVALID_GALLERY_IMAGE'].includes(error?.code)
      );
      assert.deepEqual(await readFile(privatePath), external);
      await assert.rejects(access(fixture.primaryAbsolute), { code: 'ENOENT' });
    });
  }
});

test('owned output exact acquisition never overwrites a concurrent destination writer', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const gallery = await fixture.service.list({ projectId: PROJECT_ID });
  const currentImageId = gallery.assets[0].currentImageId;
  const external = Buffer.from('concurrent quarantine writer');
  let acquisitionPath;
  const failing = fixture.createService({
    lifecycleFault: async (stage) => {
      if (stage !== 'before_owned_remove_acquire_namespace') return;
      const journal = JSON.parse(await readFile(join(
        fixture.root, '.ka', 'state', 'gallery', 'lifecycle-publication.v1.json'
      ), 'utf8'));
      const ownership = Object.values(journal.outputOwnershipByGroup)[0];
      const token = createHash('sha256')
        .update(JSON.stringify(ownership.identity)).digest('hex').slice(0, 24);
      acquisitionPath = join(dirname(fixture.primaryAbsolute), `.${token}.gallery-owned-acquire`);
      await writeFile(acquisitionPath, external);
    }
  });

  await assert.rejects(failing.deleteImages({
    projectId: PROJECT_ID,
    imageId: currentImageId,
    scope: 'asset'
  }), (error) => ['EEXIST', 'GALLERY_DELETE_OUTPUT_CONFLICT'].includes(error?.code));
  assert.deepEqual(await readFile(fixture.primaryAbsolute), PRIMARY_PNG);
  assert.deepEqual(await readFile(acquisitionPath), external);
});

test('owned removal preserves a stable-output replacement created after anchor capture', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const gallery = await fixture.service.list({ projectId: PROJECT_ID });
  const currentImageId = gallery.assets[0].currentImageId;
  const external = Buffer.from('external stable output after anchor capture');
  let acquisitionPath;
  const deleting = fixture.createService({
    lifecycleFault: async (stage) => {
      if (stage !== 'after_owned_remove_anchor_create') return;
      const journal = JSON.parse(await readFile(join(
        fixture.root, '.ka', 'state', 'gallery', 'lifecycle-publication.v1.json'
      ), 'utf8'));
      const ownership = Object.values(journal.outputOwnershipByGroup)[0];
      const token = createHash('sha256')
        .update(JSON.stringify(ownership.identity)).digest('hex').slice(0, 24);
      acquisitionPath = join(
        dirname(fixture.primaryAbsolute), `.${token}.gallery-owned-acquire`
      );
      await rm(fixture.primaryAbsolute);
      await writeFile(fixture.primaryAbsolute, external);
    }
  });

  await deleting.deleteImages({
    projectId: PROJECT_ID,
    imageId: currentImageId,
    scope: 'asset'
  });

  assert.deepEqual(await readFile(fixture.primaryAbsolute), external);
  await assert.rejects(access(acquisitionPath), { code: 'ENOENT' });
  assert.deepEqual(
    (await fixture.createService().list({ projectId: PROJECT_ID, refresh: true })).assets,
    []
  );
});

test('owned removal restores a stable-output replacement acquired at the move boundary', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const gallery = await fixture.service.list({ projectId: PROJECT_ID });
  const currentImageId = gallery.assets[0].currentImageId;
  const external = Buffer.from('external stable output at acquisition boundary');
  let acquisitionPath;
  const deleting = fixture.createService({
    lifecycleFault: async (stage) => {
      if (stage !== 'before_owned_remove_acquire_namespace') return;
      const journal = JSON.parse(await readFile(join(
        fixture.root, '.ka', 'state', 'gallery', 'lifecycle-publication.v1.json'
      ), 'utf8'));
      const ownership = Object.values(journal.outputOwnershipByGroup)[0];
      const token = createHash('sha256')
        .update(JSON.stringify(ownership.identity)).digest('hex').slice(0, 24);
      acquisitionPath = join(
        dirname(fixture.primaryAbsolute), `.${token}.gallery-owned-acquire`
      );
      await rm(fixture.primaryAbsolute);
      await writeFile(fixture.primaryAbsolute, external);
    }
  });

  await deleting.deleteImages({
    projectId: PROJECT_ID,
    imageId: currentImageId,
    scope: 'asset'
  });

  assert.deepEqual(await readFile(fixture.primaryAbsolute), external);
  await assert.rejects(access(acquisitionPath), { code: 'ENOENT' });
  assert.deepEqual(
    (await fixture.createService().list({ projectId: PROJECT_ID, refresh: true })).assets,
    []
  );
});

test('exact acquisition rejects a public replacement before private restore phases', async (t) => {
  for (const crashStage of [
    'before_owned_remove_acquire_restore',
    'after_owned_remove_acquire_restore'
  ]) {
    await t.test(crashStage, async (context) => {
      const fixture = await makeProject();
      context.after(() => rm(fixture.root, { recursive: true, force: true }));
      const gallery = await fixture.service.list({ projectId: PROJECT_ID });
      const currentImageId = gallery.assets[0].currentImageId;
      const external = Buffer.from(`external stable output for ${crashStage}`);
      let reachedRestore = false;
      const deleting = fixture.createService({
        lifecycleFault: async (stage) => {
          if (stage === 'before_owned_remove_acquire_namespace') {
            await rm(fixture.primaryAbsolute);
            await writeFile(fixture.primaryAbsolute, external);
          }
          if (stage === crashStage) reachedRestore = true;
        }
      });
      await deleting.deleteImages({
        projectId: PROJECT_ID,
        imageId: currentImageId,
        scope: 'asset'
      });

      assert.equal(reachedRestore, false);
      const restarted = fixture.createService();
      assert.deepEqual(
        (await restarted.list({ projectId: PROJECT_ID, refresh: true })).assets,
        []
      );
      assert.deepEqual(await readFile(fixture.primaryAbsolute), external);
      const outputNames = await readdir(dirname(fixture.primaryAbsolute));
      assert.equal(outputNames.some((name) => name.includes('.gallery-owned-')), false);
    });
  }
});

test('owned removal never moves an external source replaced at exact acquisition', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const currentImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
    .assets[0].currentImageId;
  const external = Buffer.from('external source at the owned-remove namespace boundary');
  let crossedMoveBoundary = false;
  const deleting = fixture.createService({
    lifecycleFault: async (stage) => {
      if (stage === 'before_owned_remove_acquire_namespace') {
        await rm(fixture.primaryAbsolute);
        await writeFile(fixture.primaryAbsolute, external);
      }
      if (stage === 'after_owned_remove_acquire_move_unjournaled') crossedMoveBoundary = true;
    }
  });
  await deleting.deleteImages({
    projectId: PROJECT_ID,
    imageId: currentImageId,
    scope: 'asset'
  });

  assert.equal(crossedMoveBoundary, false);
  const gallery = await fixture.createService().list({ projectId: PROJECT_ID, refresh: true });
  assert.deepEqual(gallery.assets, []);
  assert.deepEqual(await readFile(fixture.primaryAbsolute), external);
  const outputNames = await readdir(dirname(fixture.primaryAbsolute));
  assert.equal(outputNames.some((name) => name.includes('.gallery-owned-')), false);
});

test('owned removal leaves a pre-acquisition external source public across restart', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const currentImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
    .assets[0].currentImageId;
  const movedExternal = Buffer.from('external output moved by owned removal');
  let acquisitionPath;
  let crossedMoveBoundary = false;
  const deleting = fixture.createService({
    lifecycleFault: async (stage) => {
      if (stage === 'before_owned_remove_acquire_namespace') {
        const journal = JSON.parse(await readFile(join(
          fixture.root, '.ka', 'state', 'gallery', 'lifecycle-publication.v1.json'
        ), 'utf8'));
        const ownership = Object.values(journal.outputOwnershipByGroup)[0];
        const token = createHash('sha256')
          .update(JSON.stringify(ownership.identity)).digest('hex').slice(0, 24);
        acquisitionPath = join(
          dirname(fixture.primaryAbsolute), `.${token}.gallery-owned-acquire`
        );
        await rm(fixture.primaryAbsolute);
        await writeFile(fixture.primaryAbsolute, movedExternal);
      }
      if (stage === 'after_owned_remove_acquire_move') crossedMoveBoundary = true;
    }
  });
  await deleting.deleteImages({
    projectId: PROJECT_ID,
    imageId: currentImageId,
    scope: 'asset'
  });

  assert.equal(crossedMoveBoundary, false);
  assert.deepEqual(
    (await fixture.createService().list({ projectId: PROJECT_ID, refresh: true })).assets,
    []
  );
  assert.deepEqual(await readFile(fixture.primaryAbsolute), movedExternal);
  await assert.rejects(access(acquisitionPath), { code: 'ENOENT' });
});

test('owned removal has no private restore phase for a rejected external source', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const currentImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
    .assets[0].currentImageId;
  const movedExternal = Buffer.from('external output awaiting exact restore');
  let acquisitionPath;
  let reachedRestore = false;
  const deleting = fixture.createService({
    lifecycleFault: async (stage) => {
      if (stage === 'before_owned_remove_acquire_namespace') {
        const journal = JSON.parse(await readFile(join(
          fixture.root, '.ka', 'state', 'gallery', 'lifecycle-publication.v1.json'
        ), 'utf8'));
        const ownership = Object.values(journal.outputOwnershipByGroup)[0];
        const token = createHash('sha256')
          .update(JSON.stringify(ownership.identity)).digest('hex').slice(0, 24);
        acquisitionPath = join(
          dirname(fixture.primaryAbsolute), `.${token}.gallery-owned-acquire`
        );
        await rm(fixture.primaryAbsolute);
        await writeFile(fixture.primaryAbsolute, movedExternal);
      }
      if (stage === 'before_owned_remove_acquire_restore') reachedRestore = true;
    }
  });

  await deleting.deleteImages({
    projectId: PROJECT_ID,
    imageId: currentImageId,
    scope: 'asset'
  });
  assert.equal(reachedRestore, false);
  assert.deepEqual(await readFile(fixture.primaryAbsolute), movedExternal);
  await assert.rejects(access(acquisitionPath), { code: 'ENOENT' });
});

test('owned removal replay accepts Windows tunneled birthtime for its exact acquisition', {
  skip: process.platform !== 'win32'
}, async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const currentImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
    .assets[0].currentImageId;
  let acquisitionPath;
  const crashing = fixture.createService({
    lifecycleFault: async (stage) => {
      if (stage === 'before_owned_remove_acquire_move') {
        const journal = JSON.parse(await readFile(join(
          fixture.root, '.ka', 'state', 'gallery', 'lifecycle-publication.v1.json'
        ), 'utf8'));
        const ownership = Object.values(journal.outputOwnershipByGroup)[0];
        const token = createHash('sha256')
          .update(JSON.stringify(ownership.identity)).digest('hex').slice(0, 24);
        acquisitionPath = join(
          dirname(fixture.primaryAbsolute), `.${token}.gallery-owned-acquire`
        );
        await writeFile(acquisitionPath, 'Windows name-tunneling seed');
        await rm(acquisitionPath);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      if (stage !== 'after_owned_remove_acquire_move') return;
      const journalPath = join(fixture.root, '.ka', 'state', 'gallery', 'lifecycle-publication.v1.json');
      const moved = JSON.parse(await readFile(journalPath, 'utf8'));
      const before = fileIdentity(await lstat(acquisitionPath, { bigint: true }));
      await setWindowsCreationTime(acquisitionPath);
      const acquired = fileIdentity(await lstat(acquisitionPath, { bigint: true }));
      assert.equal(acquired.inoExact, before.inoExact);
      assert.deepEqual(await readFile(acquisitionPath), PRIMARY_PNG);
      // Model the native bridge recording its post-rename identity durably.
      moved.ownedRemoval.acquiredIdentity = acquired;
      await writeJson(journalPath, moved);
      const error = new Error('crash:owned-remove-tunneled-birthtime');
      error.simulateProcessCrash = true;
      throw error;
    }
  });
  await assert.rejects(crashing.deleteImages({
    projectId: PROJECT_ID,
    imageId: currentImageId,
    scope: 'asset'
  }), /crash:owned-remove-tunneled-birthtime/u);

  const journalPath = join(
    fixture.root, '.ka', 'state', 'gallery', 'lifecycle-publication.v1.json'
  );
  const journal = JSON.parse(await readFile(journalPath, 'utf8'));
  assert.equal(journal.ownedRemoval.phase, 'moved');
  assert.notEqual(
    journal.ownedRemoval.acquireIdentity.birthtimeMs,
    journal.ownedRemoval.acquiredIdentity.birthtimeMs
  );

  const gallery = await fixture.createService().list({ projectId: PROJECT_ID, refresh: true });
  assert.deepEqual(gallery.assets, []);
  await assert.rejects(access(fixture.primaryAbsolute), { code: 'ENOENT' });
});

test('logical delete preserves an overwritten or invalid delivery source it no longer owns', async (t) => {
  for (const [label, replacement] of [
    ['same-png', DERIVED_PNG],
    ['different-png', PRIMARY_PNG],
    ['invalid-png', Buffer.from('external replacement')]
  ]) {
    await t.test(label, async (context) => {
      const fixture = await makeProject();
      context.after(() => rm(fixture.root, { recursive: true, force: true }));
      const primaryImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
        .assets[0].currentImageId;
      const derived = await registerDerived(
        fixture, primaryImageId, `overwritten-source-${label}`, 'derivation',
        '2026-08-30T02:01:00.000Z'
      );
      const sourcePath = join(
        fixture.root,
        ...`输出/资产图/返修/角色/${ASSET_ID}/${derived.childImageId}.png`.split('/')
      );
      await writeFile(sourcePath, replacement);

      const deleted = await fixture.service.deleteImages({
        projectId: PROJECT_ID,
        imageId: derived.childImageId,
        scope: 'branch'
      });
      assert.equal(deleted.deletedCount, 1);
      assert.deepEqual(await readFile(sourcePath), replacement);
      assert.equal((await fixture.service.listTrash({ projectId: PROJECT_ID })).entries.length, 1);
    });
  }
});

test('logical delete preserves a different-byte or invalid stable-output replacement', async (t) => {
  for (const [label, replacement] of [
    ['same-png', PRIMARY_PNG],
    ['different-png', DERIVED_PNG],
    ['invalid-png', Buffer.from('external output replacement')]
  ]) {
    await t.test(label, async (context) => {
      const fixture = await makeProject();
      context.after(() => rm(fixture.root, { recursive: true, force: true }));
      const primaryImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
        .assets[0].currentImageId;
      await rm(fixture.primaryAbsolute);
      await writeFile(fixture.primaryAbsolute, replacement);

      const deleted = await fixture.service.deleteImages({
        projectId: PROJECT_ID,
        imageId: primaryImageId,
        scope: 'asset'
      });
      assert.equal(deleted.deletedCount, 1);
      assert.deepEqual(await readFile(fixture.primaryAbsolute), replacement);
    });
  }
});

test('restart does not reimport an unowned delivery retained by an active trash entry', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const primaryImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
    .assets[0].currentImageId;
  await rm(fixture.primaryAbsolute, { force: true });
  await writeFile(fixture.primaryAbsolute, DERIVED_PNG);

  const deleted = await fixture.service.deleteImages({
    projectId: PROJECT_ID,
    imageId: primaryImageId,
    scope: 'asset'
  });
  assert.equal(deleted.deletedCount, 1);
  assert.deepEqual(await readFile(fixture.primaryAbsolute), DERIVED_PNG);

  const restarted = fixture.createService();
  const gallery = await restarted.list({
    projectId: PROJECT_ID,
    refresh: true,
    limit: 100,
    offset: 0
  });
  assert.deepEqual(gallery.assets, []);
  assert.equal((await restarted.listTrash({ projectId: PROJECT_ID })).entries.length, 1);
  assert.deepEqual(await readFile(fixture.primaryAbsolute), DERIVED_PNG);
  const externalDigest = sha256(DERIVED_PNG);
  await assert.rejects(access(join(
    fixture.root,
    '.ka', 'state', 'gallery', 'blobs', externalDigest.slice(0, 2), `${externalDigest}.png`
  )), { code: 'ENOENT' });
});

test('asset restore preserves a different valid external delivery and journals it as unowned', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const before = await fixture.service.list({ projectId: PROJECT_ID });
  const primaryImageId = before.assets[0].currentImageId;
  const primaryGroup = (await fixture.service.listImageGroups({
    projectId: PROJECT_ID,
    assetId: ASSET_ID
  })).groups.find((group) => group.groupType === 'primary');
  await rm(fixture.primaryAbsolute);
  await writeFile(fixture.primaryAbsolute, DERIVED_PNG);
  const externalIdentity = await lstat(fixture.primaryAbsolute);

  const deleted = await fixture.service.deleteImages({
    projectId: PROJECT_ID,
    imageId: primaryImageId,
    scope: 'asset'
  });
  await fixture.service.restoreTrash({
    projectId: PROJECT_ID,
    deletionId: deleted.deletionId
  });

  const restarted = fixture.createService();
  const restored = await restarted.list({ projectId: PROJECT_ID, refresh: true });
  assert.equal(restored.assets[0].currentImageId, primaryImageId);
  assert.deepEqual(await readFile(fixture.primaryAbsolute), DERIVED_PNG);
  const retainedIdentity = await lstat(fixture.primaryAbsolute);
  assert.equal(retainedIdentity.dev, externalIdentity.dev);
  assert.equal(retainedIdentity.ino, externalIdentity.ino);
  const currentState = JSON.parse(await readFile(join(
    fixture.root, '.ka', 'state', 'gallery', 'current.json'
  ), 'utf8'));
  assert.equal(currentState.unownedOutputByGroup[primaryGroup.groupId], primaryImageId);
  assert.equal(currentState.outputIdentityByGroup[primaryGroup.groupId], undefined);
});

test('asset restore preserves an invalid external delivery across restart', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const gallery = await fixture.service.list({ projectId: PROJECT_ID });
  const primaryImageId = gallery.assets[0].currentImageId;
  const primaryGroup = (await fixture.service.listImageGroups({
    projectId: PROJECT_ID,
    assetId: ASSET_ID
  })).groups.find((group) => group.groupType === 'primary');
  const external = Buffer.from('invalid external stable delivery');
  await rm(fixture.primaryAbsolute);
  await writeFile(fixture.primaryAbsolute, external);
  const externalIdentity = await lstat(fixture.primaryAbsolute);

  const deleted = await fixture.service.deleteImages({
    projectId: PROJECT_ID, imageId: primaryImageId, scope: 'asset'
  });
  await fixture.service.restoreTrash({
    projectId: PROJECT_ID, deletionId: deleted.deletionId
  });

  const restarted = fixture.createService();
  assert.equal(
    (await restarted.list({ projectId: PROJECT_ID, refresh: true })).assets[0].currentImageId,
    primaryImageId
  );
  assert.deepEqual(await readFile(fixture.primaryAbsolute), external);
  const retainedIdentity = await lstat(fixture.primaryAbsolute);
  assert.equal(retainedIdentity.dev, externalIdentity.dev);
  assert.equal(retainedIdentity.ino, externalIdentity.ino);
  const currentState = JSON.parse(await readFile(join(
    fixture.root, '.ka', 'state', 'gallery', 'current.json'
  ), 'utf8'));
  assert.equal(currentState.unownedOutputByGroup[primaryGroup.groupId], primaryImageId);
  assert.equal(currentState.outputIdentityByGroup[primaryGroup.groupId], undefined);
});

test('asset restore republishes a missing delivery and persists its exact ownership', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const gallery = await fixture.service.list({ projectId: PROJECT_ID });
  const primaryImageId = gallery.assets[0].currentImageId;
  const primaryGroup = (await fixture.service.listImageGroups({
    projectId: PROJECT_ID,
    assetId: ASSET_ID
  })).groups.find((group) => group.groupType === 'primary');
  const deleted = await fixture.service.deleteImages({
    projectId: PROJECT_ID, imageId: primaryImageId, scope: 'asset'
  });
  await assert.rejects(access(fixture.primaryAbsolute), { code: 'ENOENT' });

  await fixture.service.restoreTrash({
    projectId: PROJECT_ID, deletionId: deleted.deletionId
  });
  assert.deepEqual(await readFile(fixture.primaryAbsolute), PRIMARY_PNG);
  const currentState = JSON.parse(await readFile(join(
    fixture.root, '.ka', 'state', 'gallery', 'current.json'
  ), 'utf8'));
  assert.equal(typeof currentState.outputIdentityByGroup[primaryGroup.groupId].inoExact, 'string');
  assert.equal(currentState.unownedOutputByGroup[primaryGroup.groupId], undefined);

  const restarted = fixture.createService();
  assert.equal(
    (await restarted.list({ projectId: PROJECT_ID, refresh: true })).assets[0].currentImageId,
    primaryImageId
  );
  assert.deepEqual(await readFile(fixture.primaryAbsolute), PRIMARY_PNG);
});

test('restore crash never content-claims a same-byte writer that fills a missing delivery', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const primaryImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
    .assets[0].currentImageId;
  const primaryGroup = (await fixture.service.listImageGroups({
    projectId: PROJECT_ID,
    assetId: ASSET_ID
  })).groups.find((group) => group.groupType === 'primary');
  const deleted = await fixture.service.deleteImages({
    projectId: PROJECT_ID,
    imageId: primaryImageId,
    scope: 'asset'
  });
  await assert.rejects(access(fixture.primaryAbsolute), { code: 'ENOENT' });

  let externalIdentity;
  const crashing = fixture.createService({
    lifecycleFault: async (stage) => {
      if (stage !== 'after_restore_trash_persist') return;
      await writeFile(fixture.primaryAbsolute, PRIMARY_PNG);
      externalIdentity = await lstat(fixture.primaryAbsolute);
      const error = new Error('crash:restore-missing-delivery-filled');
      error.simulateProcessCrash = true;
      throw error;
    }
  });
  await assert.rejects(crashing.restoreTrash({
    projectId: PROJECT_ID,
    deletionId: deleted.deletionId
  }), /crash:restore-missing-delivery-filled/u);

  const restarted = fixture.createService();
  assert.equal(
    (await restarted.list({ projectId: PROJECT_ID, refresh: true })).assets[0].currentImageId,
    primaryImageId
  );
  const retainedIdentity = await lstat(fixture.primaryAbsolute);
  assert.equal(retainedIdentity.dev, externalIdentity.dev);
  assert.equal(retainedIdentity.ino, externalIdentity.ino);
  assert.deepEqual(await readFile(fixture.primaryAbsolute), PRIMARY_PNG);
  const currentState = JSON.parse(await readFile(join(
    fixture.root, '.ka', 'state', 'gallery', 'current.json'
  ), 'utf8'));
  assert.equal(currentState.outputIdentityByGroup[primaryGroup.groupId], undefined);
  assert.equal(currentState.unownedOutputByGroup[primaryGroup.groupId], primaryImageId);
});

test('prepared restore publication preserves an external writer that fills the missing target', async (t) => {
  for (const [name, external] of [
    ['same-byte', PRIMARY_PNG],
    ['different-byte', DERIVED_PNG],
    ['invalid', Buffer.from('external invalid prepared target')]
  ]) {
    await t.test(name, async (context) => {
      const fixture = await makeProject();
      context.after(() => rm(fixture.root, { recursive: true, force: true }));
      const primaryImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
        .assets[0].currentImageId;
      const primaryGroup = (await fixture.service.listImageGroups({
        projectId: PROJECT_ID,
        assetId: ASSET_ID
      })).groups.find((group) => group.groupType === 'primary');
      const deleted = await fixture.service.deleteImages({
        projectId: PROJECT_ID,
        imageId: primaryImageId,
        scope: 'asset'
      });
      const crashing = fixture.createService({
        lifecycleFault: async (stage) => {
          if (stage !== 'after_lifecycle_output_candidate_sync') return;
          const error = new Error(`crash:prepared-restore-${name}`);
          error.simulateProcessCrash = true;
          throw error;
        }
      });
      await assert.rejects(crashing.restoreTrash({
        projectId: PROJECT_ID,
        deletionId: deleted.deletionId
      }), new RegExp(`crash:prepared-restore-${name}`, 'u'));
      await writeFile(fixture.primaryAbsolute, external);
      const externalIdentity = await lstat(fixture.primaryAbsolute);

      const restarted = fixture.createService();
      assert.equal(
        (await restarted.list({ projectId: PROJECT_ID, refresh: true })).assets[0].currentImageId,
        primaryImageId
      );
      assert.deepEqual(await readFile(fixture.primaryAbsolute), external);
      const retained = await lstat(fixture.primaryAbsolute);
      assert.equal(retained.dev, externalIdentity.dev);
      assert.equal(retained.ino, externalIdentity.ino);
      const currentState = JSON.parse(await readFile(join(
        fixture.root, '.ka', 'state', 'gallery', 'current.json'
      ), 'utf8'));
      assert.equal(currentState.outputIdentityByGroup[primaryGroup.groupId], undefined);
      assert.equal(currentState.unownedOutputByGroup[primaryGroup.groupId], primaryImageId);
    });
  }
});

test('installing restore publication retires its exact candidate beside a same-byte external target', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const primaryImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
    .assets[0].currentImageId;
  const primaryGroup = (await fixture.service.listImageGroups({
    projectId: PROJECT_ID,
    assetId: ASSET_ID
  })).groups.find((group) => group.groupType === 'primary');
  const deleted = await fixture.service.deleteImages({
    projectId: PROJECT_ID,
    imageId: primaryImageId,
    scope: 'asset'
  });
  const crashing = fixture.createService({
    lifecycleFault: async (stage) => {
      if (stage !== 'before_lifecycle_output_candidate_exact_install') return;
      const error = new Error('crash:installing-restore-external-target');
      error.simulateProcessCrash = true;
      throw error;
    }
  });
  await assert.rejects(crashing.restoreTrash({
    projectId: PROJECT_ID,
    deletionId: deleted.deletionId
  }), /crash:installing-restore-external-target/u);
  await writeFile(fixture.primaryAbsolute, PRIMARY_PNG);
  const externalIdentity = await lstat(fixture.primaryAbsolute);

  const restarted = fixture.createService();
  assert.equal(
    (await restarted.list({ projectId: PROJECT_ID, refresh: true })).assets[0].currentImageId,
    primaryImageId
  );
  const retained = await lstat(fixture.primaryAbsolute);
  assert.equal(retained.dev, externalIdentity.dev);
  assert.equal(retained.ino, externalIdentity.ino);
  assert.deepEqual(await readFile(fixture.primaryAbsolute), PRIMARY_PNG);
  const currentState = JSON.parse(await readFile(join(
    fixture.root, '.ka', 'state', 'gallery', 'current.json'
  ), 'utf8'));
  assert.equal(currentState.outputIdentityByGroup[primaryGroup.groupId], undefined);
  assert.equal(currentState.unownedOutputByGroup[primaryGroup.groupId], primaryImageId);
});

test('delete fallback converges when the selected current blob is unavailable', async (t) => {
  for (const blobState of ['missing', 'corrupt']) {
    await t.test(blobState, async (context) => {
      const fixture = await makeProject();
      context.after(() => rm(fixture.root, { recursive: true, force: true }));
      const originalImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
        .assets[0].currentImageId;
      const revision = await registerPrimaryRevision(
        fixture,
        originalImageId,
        `unavailable-fallback-${blobState}`,
        '2026-08-30T02:01:00.000Z'
      );
      await fixture.service.setCurrent({
        projectId: PROJECT_ID,
        imageId: revision.childImageId,
        operationId: createHash('sha256').update(`fallback-${blobState}`).digest('hex').slice(0, 32)
      });
      const originalReceipt = JSON.parse(await readFile(join(
        fixture.root,
        '.ka',
        'state',
        'gallery',
        'receipts',
        `${originalImageId}.json`
      ), 'utf8'));
      const originalBlob = join(fixture.root, ...originalReceipt.blobPath.split('/'));
      if (blobState === 'missing') {
        await rm(originalBlob);
        await rm(fixture.primaryAbsolute);
      } else {
        await writeFile(originalBlob, Buffer.from('corrupt immutable fallback blob'));
      }

      const deleted = await fixture.service.deleteImages({
        projectId: PROJECT_ID,
        imageId: revision.childImageId,
        scope: 'branch'
      });
      assert.equal(deleted.deletedCount, 1);
      const restarted = fixture.createService();
      const gallery = await restarted.list({ projectId: PROJECT_ID, refresh: true });
      assert.equal(gallery.assets[0].currentImageId, originalImageId);
      assert.equal(gallery.assets[0].versions.find((item) => item.imageId === originalImageId)
        .integrityStatus, blobState);
      await assert.rejects(access(fixture.primaryAbsolute), { code: 'ENOENT' });
      const currentState = JSON.parse(await readFile(join(
        fixture.root, '.ka', 'state', 'gallery', 'current.json'
      ), 'utf8'));
      assert.equal(currentState.missingOutputByGroup[revision.registered.groupId], originalImageId);
      assert.equal(currentState.outputIdentityByGroup[revision.registered.groupId], undefined);
      assert.equal(currentState.unownedOutputByGroup[revision.registered.groupId], undefined);
    });
  }
});

test('delete fallback records missing delivery when its blob becomes unavailable after group commit', async (t) => {
  for (const blobState of ['missing', 'corrupt']) {
    await t.test(blobState, async (context) => {
      const fixture = await makeProject();
      context.after(() => rm(fixture.root, { recursive: true, force: true }));
      const originalImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
        .assets[0].currentImageId;
      const revision = await registerPrimaryRevision(
        fixture,
        originalImageId,
        `fallback-blob-after-group-commit-${blobState}`,
        '2026-08-30T02:01:00.000Z'
      );
      await fixture.service.setCurrent({
        projectId: PROJECT_ID,
        imageId: revision.childImageId,
        operationId: createHash('sha256').update(blobState).digest('hex').slice(0, 32)
      });
      const originalReceipt = JSON.parse(await readFile(join(
        fixture.root,
        '.ka',
        'state',
        'gallery',
        'receipts',
        `${originalImageId}.json`
      ), 'utf8'));
      const originalBlob = join(fixture.root, ...originalReceipt.blobPath.split('/'));
      const deleting = fixture.createService({
        lifecycleFault: async (stage) => {
          if (stage !== 'after_group_persist') return;
          if (blobState === 'missing') await rm(originalBlob, { force: true });
          else await writeFile(originalBlob, Buffer.from('corrupt after group commit'));
        }
      });

      await deleting.deleteImages({
        projectId: PROJECT_ID,
        imageId: revision.childImageId,
        scope: 'branch'
      });
      const currentState = JSON.parse(await readFile(join(
        fixture.root, '.ka', 'state', 'gallery', 'current.json'
      ), 'utf8'));
      assert.equal(currentState.missingOutputByGroup[revision.registered.groupId], originalImageId);
      await assert.rejects(access(fixture.primaryAbsolute), { code: 'ENOENT' });
      const recovered = await fixture.createService().list({
        projectId: PROJECT_ID,
        limit: 20,
        offset: 0,
        refresh: true
      });
      assert.equal(recovered.assets[0].currentImageId, originalImageId);
      assert.equal(recovered.assets[0].versions[0].integrityStatus, blobState);
    });
  }
});

test('asset restore converges without publishing an unavailable immutable blob', async (t) => {
  for (const blobState of ['missing', 'corrupt']) {
    await t.test(blobState, async (context) => {
      const fixture = await makeProject();
      context.after(() => rm(fixture.root, { recursive: true, force: true }));
      const primaryImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
        .assets[0].currentImageId;
      const primaryGroup = (await fixture.service.listImageGroups({
        projectId: PROJECT_ID,
        assetId: ASSET_ID
      })).groups.find((group) => group.groupType === 'primary');
      const receipt = JSON.parse(await readFile(join(
        fixture.root,
        '.ka',
        'state',
        'gallery',
        'receipts',
        `${primaryImageId}.json`
      ), 'utf8'));
      const blob = join(fixture.root, ...receipt.blobPath.split('/'));
      if (blobState === 'missing') {
        await rm(blob);
        await rm(fixture.primaryAbsolute);
      } else {
        await writeFile(blob, Buffer.from('corrupt immutable restore blob'));
      }

      const deleted = await fixture.service.deleteImages({
        projectId: PROJECT_ID,
        imageId: primaryImageId,
        scope: 'asset'
      });
      await fixture.service.restoreTrash({
        projectId: PROJECT_ID,
        deletionId: deleted.deletionId
      });
      const restarted = fixture.createService();
      const gallery = await restarted.list({ projectId: PROJECT_ID, refresh: true });
      assert.equal(gallery.assets[0].currentImageId, primaryImageId);
      assert.equal(gallery.assets[0].versions[0].integrityStatus, blobState);
      await assert.rejects(access(fixture.primaryAbsolute), { code: 'ENOENT' });
      const currentState = JSON.parse(await readFile(join(
        fixture.root, '.ka', 'state', 'gallery', 'current.json'
      ), 'utf8'));
      assert.equal(currentState.missingOutputByGroup[primaryGroup.groupId], primaryImageId);
      assert.equal(currentState.outputIdentityByGroup[primaryGroup.groupId], undefined);
      assert.equal(currentState.unownedOutputByGroup[primaryGroup.groupId], undefined);
    });
  }
});

test('asset restore records missing delivery when its blob becomes unavailable after group commit', async (t) => {
  for (const blobState of ['missing', 'corrupt']) {
    await t.test(blobState, async (context) => {
      const fixture = await makeProject();
      context.after(() => rm(fixture.root, { recursive: true, force: true }));
      const primaryImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
        .assets[0].currentImageId;
      const primaryGroup = (await fixture.service.listImageGroups({
        projectId: PROJECT_ID,
        assetId: ASSET_ID
      })).groups.find((group) => group.groupType === 'primary');
      const receipt = JSON.parse(await readFile(join(
        fixture.root,
        '.ka',
        'state',
        'gallery',
        'receipts',
        `${primaryImageId}.json`
      ), 'utf8'));
      const blob = join(fixture.root, ...receipt.blobPath.split('/'));
      const deleted = await fixture.service.deleteImages({
        projectId: PROJECT_ID,
        imageId: primaryImageId,
        scope: 'asset'
      });
      const restoring = fixture.createService({
        lifecycleFault: async (stage) => {
          if (stage !== 'after_restore_group_persist') return;
          if (blobState === 'missing') await rm(blob, { force: true });
          else await writeFile(blob, Buffer.from('corrupt after restore group commit'));
        }
      });

      await restoring.restoreTrash({
        projectId: PROJECT_ID,
        deletionId: deleted.deletionId
      });
      const currentState = JSON.parse(await readFile(join(
        fixture.root, '.ka', 'state', 'gallery', 'current.json'
      ), 'utf8'));
      assert.equal(currentState.missingOutputByGroup[primaryGroup.groupId], primaryImageId);
      await assert.rejects(access(fixture.primaryAbsolute), { code: 'ENOENT' });
      const recovered = await fixture.createService().list({
        projectId: PROJECT_ID,
        limit: 20,
        offset: 0,
        refresh: true
      });
      assert.equal(recovered.assets[0].currentImageId, primaryImageId);
      assert.equal(recovered.assets[0].versions[0].integrityStatus, blobState);
    });
  }
});

test('restore crash preserves an external delivery marker and converges on restart', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const primaryImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
    .assets[0].currentImageId;
  const primaryGroup = (await fixture.service.listImageGroups({
    projectId: PROJECT_ID,
    assetId: ASSET_ID
  })).groups.find((group) => group.groupType === 'primary');
  await rm(fixture.primaryAbsolute);
  await writeFile(fixture.primaryAbsolute, DERIVED_PNG);
  const externalIdentity = await lstat(fixture.primaryAbsolute);
  const deleted = await fixture.service.deleteImages({
    projectId: PROJECT_ID, imageId: primaryImageId, scope: 'asset'
  });
  const crashing = fixture.createService({
    lifecycleFault: async (stage) => {
      if (stage !== 'after_restore_trash_persist') return;
      const error = new Error('crash:restore-external-delivery');
      error.simulateProcessCrash = true;
      throw error;
    }
  });
  await assert.rejects(crashing.restoreTrash({
    projectId: PROJECT_ID, deletionId: deleted.deletionId
  }), /crash:restore-external-delivery/u);

  const restarted = fixture.createService();
  assert.equal(
    (await restarted.list({ projectId: PROJECT_ID, refresh: true })).assets[0].currentImageId,
    primaryImageId
  );
  const retainedIdentity = await lstat(fixture.primaryAbsolute);
  assert.equal(retainedIdentity.dev, externalIdentity.dev);
  assert.equal(retainedIdentity.ino, externalIdentity.ino);
  const currentState = JSON.parse(await readFile(join(
    fixture.root, '.ka', 'state', 'gallery', 'current.json'
  ), 'utf8'));
  assert.equal(currentState.unownedOutputByGroup[primaryGroup.groupId], primaryImageId);
  await assert.rejects(access(join(
    fixture.root, '.ka', 'state', 'gallery', 'lifecycle-publication.v1.json'
  )), { code: 'ENOENT' });
});

test('trash delivery suppression ends at purge and does not hide a different asset identity', async (t) => {
  await t.test('purge releases the delivery origin', async (context) => {
    const fixture = await makeProject();
    context.after(() => rm(fixture.root, { recursive: true, force: true }));
    const currentImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
      .assets[0].currentImageId;
    await writeFile(fixture.primaryAbsolute, DERIVED_PNG);
    await fixture.service.deleteImages({
      projectId: PROJECT_ID, imageId: currentImageId, scope: 'asset'
    });
    const [entry] = (await fixture.service.listTrash({ projectId: PROJECT_ID })).entries;
    await fixture.service.permanentlyDeleteTrash({
      projectId: PROJECT_ID, deletionId: entry.deletionId
    });

    const gallery = await fixture.createService().list({
      projectId: PROJECT_ID, refresh: true, limit: 100, offset: 0
    });
    assert.equal(gallery.assets[0].assetId, ASSET_ID);
  });

  await t.test('a new asset identity may reuse the same delivery path', async (context) => {
    const fixture = await makeProject();
    context.after(() => rm(fixture.root, { recursive: true, force: true }));
    const currentImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
      .assets[0].currentImageId;
    await writeFile(fixture.primaryAbsolute, DERIVED_PNG);
    await fixture.service.deleteImages({
      projectId: PROJECT_ID, imageId: currentImageId, scope: 'asset'
    });
    const replacementId = 'CHAR-002-EP1';
    await Promise.all([
      writeJson(join(fixture.root, 'cache', '出图队列.json'), {
        version: 4,
        items: [{
          key: `角色:${replacementId}`,
          sheetName: '角色',
          assetId: replacementId,
          assetName: '李婉',
          prompt: '新资产',
          outputPath: PRIMARY_PATH,
          inputFingerprint: 'replacement-input'
        }]
      }),
      writeJson(join(fixture.root, 'cache', '出图进度.json'), {
        version: 3,
        items: {
          [`角色:${replacementId}`]: {
            status: 'completed',
            backend: 'builtin',
            outputPath: PRIMARY_PATH,
            inputFingerprint: 'replacement-input',
            updatedAt: '2026-08-30T02:10:00.000Z'
          }
        }
      })
    ]);

    const gallery = await fixture.createService().list({
      projectId: PROJECT_ID, refresh: true, limit: 100, offset: 0
    });
    assert.equal(gallery.assets[0].assetId, replacementId);
    assert.equal((await fixture.service.listTrash({ projectId: PROJECT_ID })).entries.length, 1);
  });
});

test('primary current rollback preserves an unowned stable output while completing logical delete', async (t) => {
  for (const [label, replacement] of [
    ['different-png', PRIMARY_PNG],
    ['invalid-png', Buffer.from('external current replacement')]
  ]) {
    await t.test(label, async (context) => {
      const fixture = await makeProject();
      context.after(() => rm(fixture.root, { recursive: true, force: true }));
      const originalImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
        .assets[0].currentImageId;
      const revision = await registerPrimaryRevision(
        fixture, originalImageId, `unowned-current-${label}`, '2026-08-30T02:01:00.000Z'
      );
      await fixture.service.setCurrent({
        projectId: PROJECT_ID,
        imageId: revision.childImageId,
        operationId: label === 'different-png' ? 'e'.repeat(32) : 'f'.repeat(32)
      });
      await writeFile(fixture.primaryAbsolute, replacement);

      const deleted = await fixture.service.deleteImages({
        projectId: PROJECT_ID,
        imageId: revision.childImageId,
        scope: 'branch'
      });
      assert.equal(deleted.deletedCount, 1);
      const gallery = await fixture.service.list({ projectId: PROJECT_ID });
      assert.equal(gallery.assets[0].currentImageId, originalImageId);
      assert.deepEqual(await readFile(fixture.primaryAbsolute), replacement);
    });
  }
});

test('delete recovery republishes a missing primary fallback and persists ownership', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const originalImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
    .assets[0].currentImageId;
  const revision = await registerPrimaryRevision(
    fixture, originalImageId, 'missing-current-fallback', '2026-08-30T02:01:00.000Z'
  );
  await fixture.service.setCurrent({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    operationId: '1'.repeat(32)
  });
  await rm(fixture.primaryAbsolute);
  const crashing = fixture.createService({
    lifecycleFault: async (stage) => {
      if (stage !== 'after_group_persist') return;
      const error = new Error('crash:missing-primary-fallback');
      error.simulateProcessCrash = true;
      throw error;
    }
  });
  await assert.rejects(crashing.deleteImages({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    scope: 'branch'
  }), /crash:missing-primary-fallback/u);

  const restarted = fixture.createService();
  const gallery = await restarted.list({ projectId: PROJECT_ID, refresh: true });
  assert.equal(gallery.assets[0].currentImageId, originalImageId);
  assert.deepEqual(await readFile(fixture.primaryAbsolute), PRIMARY_PNG);
  const currentState = JSON.parse(await readFile(join(
    fixture.root, '.ka', 'state', 'gallery', 'current.json'
  ), 'utf8'));
  const groupId = currentState.primaryGroupByAsset[ASSET_KEY];
  assert.equal(typeof currentState.outputIdentityByGroup[groupId].inoExact, 'string');
  assert.equal(currentState.unownedOutputByGroup[groupId], undefined);
});

test('delete output handoff crash retains publication ownership for restart and next current', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const originalImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
    .assets[0].currentImageId;
  const revision = await registerPrimaryRevision(
    fixture, originalImageId, 'delete-output-handoff', '2026-08-30T02:01:00.000Z'
  );
  await fixture.service.setCurrent({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    operationId: '2'.repeat(32)
  });
  const crashing = fixture.createService({
    lifecycleFault: async (stage) => {
      if (stage !== 'after_lifecycle_output_result_before_delivery_persist') return;
      const error = new Error('crash:delete-output-handoff');
      error.simulateProcessCrash = true;
      throw error;
    }
  });

  await assert.rejects(crashing.deleteImages({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    scope: 'branch'
  }), /crash:delete-output-handoff/u);

  const restarted = fixture.createService();
  const recovered = await restarted.list({ projectId: PROJECT_ID, refresh: true });
  assert.equal(recovered.assets[0].currentImageId, originalImageId);
  assert.deepEqual(await readFile(fixture.primaryAbsolute), PRIMARY_PNG);
  const next = await registerPrimaryRevision(
    { ...fixture, service: restarted },
    originalImageId,
    'delete-output-handoff-next',
    '2026-08-30T02:02:00.000Z'
  );
  await restarted.setCurrent({
    projectId: PROJECT_ID,
    imageId: next.childImageId,
    operationId: '3'.repeat(32)
  });
  assert.deepEqual(await readFile(fixture.primaryAbsolute), DERIVED_PNG);
});

test('restore output handoff crash replays the terminal publication before next current', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const originalImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
    .assets[0].currentImageId;
  const revision = await registerPrimaryRevision(
    fixture, originalImageId, 'restore-output-handoff', '2026-08-30T02:01:00.000Z'
  );
  const deleted = await fixture.service.deleteImages({
    projectId: PROJECT_ID,
    imageId: originalImageId,
    scope: 'asset'
  });
  await assert.rejects(access(fixture.primaryAbsolute), { code: 'ENOENT' });
  const crashing = fixture.createService({
    lifecycleFault: async (stage) => {
      if (stage !== 'after_lifecycle_output_result_before_delivery_persist') return;
      const error = new Error('crash:restore-output-handoff');
      error.simulateProcessCrash = true;
      throw error;
    }
  });

  await assert.rejects(crashing.restoreTrash({
    projectId: PROJECT_ID,
    deletionId: deleted.deletionId
  }), /crash:restore-output-handoff/u);
  const journal = JSON.parse(await readFile(join(
    fixture.root, '.ka', 'state', 'gallery', 'lifecycle-publication.v1.json'
  ), 'utf8'));
  assert.equal(journal.output.phase, 'cleaned');
  assert.deepEqual(journal.restore.outputIdentityByGroup, {});

  const restarted = fixture.createService();
  const recovered = await restarted.list({ projectId: PROJECT_ID, refresh: true });
  assert.equal(recovered.assets[0].currentImageId, originalImageId);
  assert.deepEqual(await readFile(fixture.primaryAbsolute), PRIMARY_PNG);
  await restarted.setCurrent({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    operationId: '4'.repeat(32)
  });
  assert.deepEqual(await readFile(fixture.primaryAbsolute), DERIVED_PNG);
});

test('registration replay recovers blob, immutable receipt, and derived group publication windows', async (t) => {
  for (const stage of ['after_blob_install', 'after_receipt_store', 'after_group_store']) {
    await t.test(stage, async (context) => {
      const fixture = await makeProject();
      context.after(() => rm(fixture.root, { recursive: true, force: true }));
      const primaryImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
        .assets[0].currentImageId;
      const childImageId = imageId(`registration-crash-${stage}`);
      const receipt = derivedReceipt({
        parentImageId: primaryImageId,
        childImageId,
        originKind: 'derivation',
        createdAt: '2026-08-30T02:01:00.000Z'
      });
      await writePng(fixture.root, receipt.source.path, DERIVED_PNG);
      const crashing = fixture.createService({
        registrationFault: async (candidate) => {
          if (candidate !== stage) return;
          const error = new Error(`registration-crash:${stage}`);
          error.simulateProcessCrash = true;
          throw error;
        }
      });
      await assert.rejects(crashing.registerReceipt({ projectId: PROJECT_ID, receipt }),
        new RegExp(`registration-crash:${stage}`, 'u'));

      const restarted = fixture.createService();
      const replay = await restarted.registerReceipt({ projectId: PROJECT_ID, receipt });
      const group = await restarted.getImageGroup({
        projectId: PROJECT_ID,
        groupId: replay.groupId
      });
      assert.equal(group.groupType, 'derived');
      assert.equal(group.purpose, 'turnaround');
      assert.equal(group.currentVersionId, childImageId);
      assert.equal((await restarted.list({ projectId: PROJECT_ID })).assets[0].currentImageId,
        primaryImageId);
      assert.deepEqual(await readFile(fixture.primaryAbsolute), PRIMARY_PNG);
    });
  }
});

test('independent service instances publish at most one concurrent lifecycle owner', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const primaryImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
    .assets[0].currentImageId;
  const services = [fixture.createService(), fixture.createService()];
  const results = await Promise.allSettled(services.map((service) => service.deleteImages({
    projectId: PROJECT_ID,
    imageId: primaryImageId,
    scope: 'asset'
  })));

  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter((result) => result.status === 'rejected').length, 1);
  const restarted = fixture.createService();
  const trash = await restarted.listTrash({ projectId: PROJECT_ID });
  assert.equal(trash.entries.length, 1);
  assert.deepEqual(trash.entries[0].imageIds, [primaryImageId]);
});

test('recovery never removes a same-bytes stable output replacement it does not own', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const primaryImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
    .assets[0].currentImageId;
  const crashing = fixture.createService({
    lifecycleFault: async (stage) => {
      if (stage !== 'after_group_persist') return;
      const error = new Error('crash:before-owned-output-remove');
      error.simulateProcessCrash = true;
      throw error;
    }
  });
  await assert.rejects(crashing.deleteImages({
    projectId: PROJECT_ID,
    imageId: primaryImageId,
    scope: 'asset'
  }), /crash:before-owned-output-remove/u);
  await rm(fixture.primaryAbsolute);
  await writeFile(fixture.primaryAbsolute, PRIMARY_PNG);
  const externalIdentity = await lstat(fixture.primaryAbsolute);

  const restarted = fixture.createService();
  const gallery = await restarted.list({ projectId: PROJECT_ID, refresh: true });
  assert.deepEqual(gallery.assets, []);
  assert.deepEqual(await readFile(fixture.primaryAbsolute), PRIMARY_PNG);
  const retainedIdentity = await lstat(fixture.primaryAbsolute);
  assert.equal(retainedIdentity.dev, externalIdentity.dev);
  assert.equal(retainedIdentity.ino, externalIdentity.ino);
  await assert.rejects(access(join(
    fixture.root, '.ka', 'state', 'gallery', 'lifecycle-publication.v1.json'
  )), { code: 'ENOENT' });
});

test('failed lifecycle output rollback preserves a same-bytes replacement from another writer', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const originalImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
    .assets[0].currentImageId;
  const revision = await registerPrimaryRevision(
    fixture, originalImageId, 'rollback-owner-revision', '2026-08-30T02:01:00.000Z'
  );
  await fixture.service.setCurrent({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    operationId: '8'.repeat(32)
  });
  const failing = fixture.createService({
    lifecycleFault: async (stage) => {
      if (stage !== 'after_lifecycle_output_detach') return;
      await writeFile(fixture.primaryAbsolute, PRIMARY_PNG);
      throw new Error('rollback-owner-fault');
    }
  });

  await assert.rejects(failing.deleteImages({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    scope: 'branch'
  }), /rollback-owner-fault/u);
  assert.deepEqual(await readFile(fixture.primaryAbsolute), PRIMARY_PNG);
});

test('candidate recovery preserves a same-bytes replacement and retries a fresh path', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const originalImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
    .assets[0].currentImageId;
  const revision = await registerPrimaryRevision(
    fixture, originalImageId, 'candidate-owner-revision', '2026-08-30T02:01:00.000Z'
  );
  await fixture.service.setCurrent({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    operationId: 'a'.repeat(32)
  });
  let replacedCandidate;
  const crashing = fixture.createService({
    lifecycleFault: async (stage) => {
      if (stage !== 'after_lifecycle_output_candidate_sync') return;
      const journalPath = join(
        fixture.root, '.ka', 'state', 'gallery', 'lifecycle-publication.v1.json'
      );
      const journal = JSON.parse(await readFile(journalPath, 'utf8'));
      replacedCandidate = join(fixture.root, ...journal.output.candidatePath.split('/'));
      const bytes = await readFile(replacedCandidate);
      await rm(replacedCandidate);
      await writeFile(replacedCandidate, bytes);
      const error = new Error('crash:candidate-owner-replaced');
      error.simulateProcessCrash = true;
      throw error;
    }
  });
  await assert.rejects(crashing.deleteImages({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    scope: 'branch'
  }), /candidate-owner-replaced/u);

  const gallery = await fixture.createService().list({ projectId: PROJECT_ID, refresh: true });
  assert.equal(gallery.assets[0].currentImageId, originalImageId);
  assert.deepEqual(await readFile(fixture.primaryAbsolute), PRIMARY_PNG);
  assert.deepEqual(await readFile(replacedCandidate), PRIMARY_PNG);
  await assert.rejects(access(join(
    fixture.root, '.ka', 'state', 'gallery', 'lifecycle-publication.v1.json'
  )), { code: 'ENOENT' });
});

test('candidate restart checks the full journaled identity before truncating', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const originalImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
    .assets[0].currentImageId;
  const revision = await registerPrimaryRevision(
    fixture, originalImageId, 'candidate-full-identity', '2026-08-30T02:01:00.000Z'
  );
  await fixture.service.setCurrent({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    operationId: 'b'.repeat(32)
  });
  const foreignBytes = Buffer.from('external-writer-mutated-candidate');
  let candidatePath;
  let foreignIdentity;
  const crashing = fixture.createService({
    lifecycleFault: async (stage) => {
      if (stage !== 'after_lifecycle_output_candidate_reserve_journaled') return;
      const journal = JSON.parse(await readFile(join(
        fixture.root, '.ka', 'state', 'gallery', 'lifecycle-publication.v1.json'
      ), 'utf8'));
      candidatePath = join(fixture.root, ...journal.output.candidatePath.split('/'));
      await writeFile(candidatePath, foreignBytes);
      foreignIdentity = await lstat(candidatePath);
      const error = new Error('crash:candidate-full-identity');
      error.simulateProcessCrash = true;
      throw error;
    }
  });
  await assert.rejects(crashing.deleteImages({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    scope: 'branch'
  }), /crash:candidate-full-identity/u);

  const restarted = fixture.createService();
  const recovered = await restarted.list({ projectId: PROJECT_ID, refresh: true });
  assert.equal(recovered.assets[0].currentImageId, originalImageId);
  assert.deepEqual(await readFile(candidatePath), foreignBytes);
  const retained = await lstat(candidatePath);
  assert.equal(retained.dev, foreignIdentity.dev);
  assert.equal(retained.ino, foreignIdentity.ino);
  assert.deepEqual(await readFile(fixture.primaryAbsolute), PRIMARY_PNG);
});

test('candidate recovery never adopts an external replacement from the unjournaled reserve window', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const originalImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
    .assets[0].currentImageId;
  const revision = await registerPrimaryRevision(
    fixture, originalImageId, 'candidate-reserve-revision', '2026-08-30T02:01:00.000Z'
  );
  await fixture.service.setCurrent({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    operationId: 'b'.repeat(32)
  });
  let replacedCandidate;
  const crashing = fixture.createService({
    lifecycleFault: async (stage) => {
      if (stage !== 'after_lifecycle_output_candidate_reserve_unjournaled') return;
      const outputDirectory = dirname(fixture.primaryAbsolute);
      const name = (await readdir(outputDirectory))
        .find((candidate) => candidate.endsWith('.gallery-lifecycle.tmp'));
      assert.ok(name);
      replacedCandidate = join(outputDirectory, name);
      await rm(replacedCandidate);
      await writeFile(replacedCandidate, PRIMARY_PNG);
      const error = new Error('crash:candidate-reserve-replaced');
      error.simulateProcessCrash = true;
      throw error;
    }
  });
  await assert.rejects(crashing.deleteImages({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    scope: 'branch'
  }), /candidate-reserve-replaced/u);

  const restarted = fixture.createService();
  const gallery = await restarted.list({ projectId: PROJECT_ID, refresh: true });
  assert.equal(gallery.assets[0].currentImageId, originalImageId);
  assert.deepEqual(await readFile(replacedCandidate), PRIMARY_PNG);
});

test('missing retired output replays a journaled fresh-candidate reset reserve', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const originalImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
    .assets[0].currentImageId;
  const revision = await registerPrimaryRevision(
    fixture, originalImageId, 'candidate-reset-revision', '2026-08-30T02:01:00.000Z'
  );
  await fixture.service.setCurrent({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    operationId: '9'.repeat(32)
  });
  const retiring = fixture.createService({
    lifecycleFault: async (stage) => {
      if (stage !== 'after_lifecycle_output_candidate_retire') return;
      const error = new Error('crash:candidate-retired');
      error.simulateProcessCrash = true;
      throw error;
    }
  });
  await assert.rejects(retiring.deleteImages({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    scope: 'branch'
  }), /candidate-retired/u);
  await rm(fixture.primaryAbsolute, { force: true });

  const resetting = fixture.createService({
    lifecycleFault: async (stage) => {
      if (stage !== 'after_lifecycle_output_candidate_reset_reserve_unjournaled') return;
      const error = new Error('crash:candidate-reset-reserve');
      error.simulateProcessCrash = true;
      throw error;
    }
  });
  await assert.rejects(
    resetting.list({ projectId: PROJECT_ID, refresh: true }),
    /candidate-reset-reserve/u
  );

  const restarted = fixture.createService();
  const gallery = await restarted.list({ projectId: PROJECT_ID, refresh: true });
  assert.equal(gallery.assets[0].currentImageId, originalImageId);
  assert.deepEqual(await readFile(fixture.primaryAbsolute), PRIMARY_PNG);
});

test('candidate reset preserves a same-token replacement and journals a fresh path', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const originalImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
    .assets[0].currentImageId;
  const revision = await registerPrimaryRevision(
    fixture, originalImageId, 'candidate-reset-token-replacement', '2026-08-30T02:01:00.000Z'
  );
  await fixture.service.setCurrent({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    operationId: '1'.repeat(32)
  });
  const retiring = fixture.createService({
    lifecycleFault: async (stage) => {
      if (stage !== 'after_lifecycle_output_candidate_retire') return;
      const error = new Error('crash:candidate-retired-for-token-replacement');
      error.simulateProcessCrash = true;
      throw error;
    }
  });
  await assert.rejects(retiring.deleteImages({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    scope: 'branch'
  }), /candidate-retired-for-token-replacement/u);
  await rm(fixture.primaryAbsolute, { force: true });

  let collidedCandidate;
  let retainedToken;
  const resetting = fixture.createService({
    lifecycleFault: async (stage) => {
      if (stage !== 'after_lifecycle_output_candidate_reset_reserve_unjournaled') return;
      const journal = JSON.parse(await readFile(join(
        fixture.root, '.ka', 'state', 'gallery', 'lifecycle-publication.v1.json'
      ), 'utf8'));
      collidedCandidate = join(fixture.root, ...journal.output.candidatePath.split('/'));
      retainedToken = journal.output.candidateReservationToken;
      await rm(collidedCandidate);
      await writeFile(collidedCandidate, retainedToken);
      const error = new Error('crash:candidate-reset-token-replaced');
      error.simulateProcessCrash = true;
      throw error;
    }
  });
  await assert.rejects(
    resetting.list({ projectId: PROJECT_ID, refresh: true }),
    /candidate-reset-token-replaced/u
  );

  const restarted = fixture.createService();
  const gallery = await restarted.list({ projectId: PROJECT_ID, refresh: true });
  assert.equal(gallery.assets[0].currentImageId, originalImageId);
  assert.deepEqual(await readFile(fixture.primaryAbsolute), PRIMARY_PNG);
  assert.equal(await readFile(collidedCandidate, 'utf8'), retainedToken);
});

test('publication recovery preserves a same-bytes external target and converges deletion', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const originalImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
    .assets[0].currentImageId;
  const revision = await registerPrimaryRevision(
    fixture, originalImageId, 'copy-target-owner-revision', '2026-08-30T02:01:00.000Z'
  );
  await fixture.service.setCurrent({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    operationId: '6'.repeat(32)
  });
  const crashing = fixture.createService({
    lifecycleFault: async (stage) => {
      if (stage !== 'after_lifecycle_output_target_identity_journaled') return;
      const journal = JSON.parse(await readFile(join(
        fixture.root, '.ka', 'state', 'gallery', 'lifecycle-publication.v1.json'
      ), 'utf8'));
      const bytes = await readFile(fixture.primaryAbsolute);
      await rm(fixture.primaryAbsolute);
      await writeFile(fixture.primaryAbsolute, bytes);
      const candidateMtime = new Date(journal.output.candidateIdentity.mtimeMs);
      await utimes(fixture.primaryAbsolute, candidateMtime, candidateMtime);
      const error = new Error('crash:copy-target-owner-replaced');
      error.simulateProcessCrash = true;
      throw error;
    }
  });
  await assert.rejects(crashing.deleteImages({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    scope: 'branch'
  }), (error) => /copy-target-owner-replaced/u.test(error?.message)
    || /copy-target-owner-replaced/u.test(error?.cause?.message));

  const restarted = fixture.createService();
  const recovered = await restarted.list({ projectId: PROJECT_ID, refresh: true });
  assert.equal(recovered.assets[0].currentImageId, originalImageId);
  assert.deepEqual(await readFile(fixture.primaryAbsolute), PRIMARY_PNG);
});

test('installed and retired publication recovery preserve an external output as unowned', async (t) => {
  for (const crashStage of [
    'after_lifecycle_output_namespace',
    'after_lifecycle_output_candidate_retire'
  ]) {
    await t.test(crashStage, async (context) => {
      const fixture = await makeProject();
      context.after(() => rm(fixture.root, { recursive: true, force: true }));
      const originalImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
        .assets[0].currentImageId;
      const revision = await registerPrimaryRevision(
        fixture,
        originalImageId,
        `external-${crashStage}`,
        '2026-08-30T02:01:00.000Z'
      );
      await fixture.service.setCurrent({
        projectId: PROJECT_ID,
        imageId: revision.childImageId,
        operationId: createHash('sha256').update(crashStage).digest('hex').slice(0, 32)
      });
      let externalIdentity;
      const crashing = fixture.createService({
        lifecycleFault: async (stage) => {
          if (stage !== crashStage) return;
          const bytes = await readFile(fixture.primaryAbsolute);
          await rm(fixture.primaryAbsolute);
          await writeFile(fixture.primaryAbsolute, bytes);
          externalIdentity = await lstat(fixture.primaryAbsolute);
          const error = new Error(`crash:external-${crashStage}`);
          error.simulateProcessCrash = true;
          throw error;
        }
      });
      await assert.rejects(crashing.deleteImages({
        projectId: PROJECT_ID,
        imageId: revision.childImageId,
        scope: 'branch'
      }), new RegExp(`crash:external-${crashStage}`, 'u'));

      const restarted = fixture.createService();
      const recovered = await restarted.list({ projectId: PROJECT_ID, refresh: true });
      assert.equal(recovered.assets[0].currentImageId, originalImageId);
      const retained = await lstat(fixture.primaryAbsolute);
      assert.equal(retained.dev, externalIdentity.dev);
      assert.equal(retained.ino, externalIdentity.ino);
      const currentState = JSON.parse(await readFile(join(
        fixture.root, '.ka', 'state', 'gallery', 'current.json'
      ), 'utf8'));
      const groupId = currentState.primaryGroupByAsset[ASSET_KEY];
      assert.equal(currentState.outputIdentityByGroup[groupId], undefined);
      assert.equal(currentState.unownedOutputByGroup[groupId], originalImageId);
      await assert.rejects(access(join(
        fixture.root, '.ka', 'state', 'gallery', 'lifecycle-publication.v1.json'
      )), { code: 'ENOENT' });
    });
  }
});

test('lifecycle publication never overwrites a concurrent stable-output destination', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const originalImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
    .assets[0].currentImageId;
  const revision = await registerPrimaryRevision(
    fixture, originalImageId, 'publication-destination-revision', '2026-08-30T02:01:00.000Z'
  );
  await fixture.service.setCurrent({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    operationId: 'c'.repeat(32)
  });
  const external = Buffer.from('concurrent stable output');
  const failing = fixture.createService({
    lifecycleFault: async (stage) => {
      if (stage !== 'before_lifecycle_output_namespace_move') return;
      await writeFile(fixture.primaryAbsolute, external);
    }
  });

  await assert.rejects(failing.deleteImages({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    scope: 'branch'
  }), { code: 'GALLERY_DELETE_OUTPUT_CONFLICT' });
  assert.deepEqual(await readFile(fixture.primaryAbsolute), external);
});

test('lifecycle detachment never overwrites a concurrent backup destination', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const originalImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
    .assets[0].currentImageId;
  const revision = await registerPrimaryRevision(
    fixture, originalImageId, 'backup-destination-revision', '2026-08-30T02:01:00.000Z'
  );
  await fixture.service.setCurrent({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    operationId: 'd'.repeat(32)
  });
  const before = await readFile(fixture.primaryAbsolute);
  const external = Buffer.from('concurrent backup writer');
  let backupPath;
  const failing = fixture.createService({
    lifecycleFault: async (stage) => {
      if (stage !== 'before_lifecycle_output_backup_move') return;
      const journal = JSON.parse(await readFile(join(
        fixture.root, '.ka', 'state', 'gallery', 'lifecycle-publication.v1.json'
      ), 'utf8'));
      backupPath = join(fixture.root, ...journal.output.backupPath.split('/'));
      await writeFile(backupPath, external);
    }
  });

  await assert.rejects(failing.deleteImages({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    scope: 'branch'
  }), { code: 'GALLERY_DELETE_OUTPUT_CONFLICT' });
  assert.deepEqual(await readFile(fixture.primaryAbsolute), before);
  assert.deepEqual(await readFile(backupPath), external);
});

test('lifecycle detachment preserves a replaced stable-output source and converges deletion', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const originalImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
    .assets[0].currentImageId;
  const revision = await registerPrimaryRevision(
    fixture, originalImageId, 'backup-source-revision', '2026-08-30T02:01:00.000Z'
  );
  await fixture.service.setCurrent({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    operationId: '4'.repeat(32)
  });
  const external = PRIMARY_PNG;
  const failing = fixture.createService({
    lifecycleFault: async (stage) => {
      if (stage !== 'before_lifecycle_output_backup_move') return;
      await rm(fixture.primaryAbsolute);
      await writeFile(fixture.primaryAbsolute, external);
    }
  });

  await failing.deleteImages({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    scope: 'branch'
  });
  assert.deepEqual(await readFile(fixture.primaryAbsolute), external);
  const restarted = fixture.createService();
  const recovered = await restarted.list({ projectId: PROJECT_ID, refresh: true });
  assert.equal(recovered.assets[0].currentImageId, originalImageId);
  assert.deepEqual(await readFile(fixture.primaryAbsolute), external);
});

test('publication restores the previous output and preserves a replaced candidate source', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const originalImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
    .assets[0].currentImageId;
  const revision = await registerPrimaryRevision(
    fixture, originalImageId, 'candidate-source-revision', '2026-08-30T02:01:00.000Z'
  );
  await fixture.service.setCurrent({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    operationId: '5'.repeat(32)
  });
  let candidatePath;
  let replacedCandidate = false;
  const failing = fixture.createService({
    lifecycleFault: async (stage) => {
      if (stage !== 'before_lifecycle_output_namespace_move' || replacedCandidate) return;
      replacedCandidate = true;
      const journal = JSON.parse(await readFile(join(
        fixture.root, '.ka', 'state', 'gallery', 'lifecycle-publication.v1.json'
      ), 'utf8'));
      candidatePath = join(fixture.root, ...journal.output.candidatePath.split('/'));
      await rm(candidatePath);
      await writeFile(candidatePath, DERIVED_PNG);
    }
  });

  await failing.deleteImages({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    scope: 'branch'
  });
  assert.deepEqual(await readFile(candidatePath), DERIVED_PNG);
  const restarted = fixture.createService();
  const recovered = await restarted.list({ projectId: PROJECT_ID, refresh: true });
  assert.equal(recovered.assets[0].currentImageId, originalImageId);
  assert.deepEqual(await readFile(fixture.primaryAbsolute), PRIMARY_PNG);
  assert.deepEqual(await readFile(candidatePath), DERIVED_PNG);
});

test('lifecycle backup exact install never moves a source replaced after identity capture', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const originalImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
    .assets[0].currentImageId;
  const revision = await registerPrimaryRevision(
    fixture, originalImageId, 'backup-exact-source-revision', '2026-08-30T02:01:00.000Z'
  );
  await fixture.service.setCurrent({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    operationId: '6'.repeat(32)
  });
  const replacement = await readFile(fixture.primaryAbsolute);
  let replaced = false;
  const deleting = fixture.createService({
    lifecycleFault: async (stage) => {
      if (stage !== 'before_lifecycle_output_backup_exact_install' || replaced) return;
      replaced = true;
      await rm(fixture.primaryAbsolute);
      await writeFile(fixture.primaryAbsolute, replacement);
    }
  });

  await deleting.deleteImages({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    scope: 'branch'
  });

  assert.equal(replaced, true);
  assert.deepEqual(await readFile(fixture.primaryAbsolute), replacement);
  const recovered = await fixture.createService().list({ projectId: PROJECT_ID, refresh: true });
  assert.equal(recovered.assets[0].currentImageId, originalImageId);
});

test('lifecycle candidate exact install preserves a same-byte replacement and retries fresh', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const originalImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
    .assets[0].currentImageId;
  const revision = await registerPrimaryRevision(
    fixture, originalImageId, 'candidate-exact-source-revision', '2026-08-30T02:01:00.000Z'
  );
  await fixture.service.setCurrent({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    operationId: '7'.repeat(32)
  });
  let replacedCandidate = null;
  const deleting = fixture.createService({
    lifecycleFault: async (stage) => {
      if (stage !== 'before_lifecycle_output_candidate_exact_install' || replacedCandidate) return;
      const journal = JSON.parse(await readFile(join(
        fixture.root, '.ka', 'state', 'gallery', 'lifecycle-publication.v1.json'
      ), 'utf8'));
      replacedCandidate = join(fixture.root, ...journal.output.candidatePath.split('/'));
      await rm(replacedCandidate);
      await writeFile(replacedCandidate, PRIMARY_PNG);
    }
  });

  await deleting.deleteImages({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    scope: 'branch'
  });

  assert.ok(replacedCandidate);
  assert.deepEqual(await readFile(replacedCandidate), PRIMARY_PNG);
  assert.deepEqual(await readFile(fixture.primaryAbsolute), PRIMARY_PNG);
  const recovered = await fixture.createService().list({ projectId: PROJECT_ID, refresh: true });
  assert.equal(recovered.assets[0].currentImageId, originalImageId);
});

test('an active lifecycle publication excludes receipt and current writers across services', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const originalImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
    .assets[0].currentImageId;
  const revision = await registerPrimaryRevision(
    fixture, originalImageId, 'writer-exclusion-primary', '2026-08-30T02:01:00.000Z'
  );
  let entered;
  let release;
  const atFault = new Promise((resolve) => { entered = resolve; });
  const hold = new Promise((resolve) => { release = resolve; });
  const deletingService = fixture.createService({
    lifecycleFault: async (stage) => {
      if (stage !== 'after_trash_persist') return;
      entered();
      await hold;
    }
  });
  const deletion = deletingService.deleteImages({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    scope: 'branch'
  });
  await atFault;

  const competingService = fixture.createService();
  const derivedImageId = imageId('writer-exclusion-derived');
  const receipt = derivedReceipt({
    parentImageId: originalImageId,
    childImageId: derivedImageId,
    originKind: 'derivation',
    createdAt: '2026-08-30T02:02:00.000Z'
  });
  await writePng(fixture.root, receipt.source.path, DERIVED_PNG);
  try {
    await assert.rejects(competingService.registerReceipt({ projectId: PROJECT_ID, receipt }), {
      code: 'GALLERY_MUTATION_BUSY'
    });
    await assert.rejects(competingService.setCurrent({
      projectId: PROJECT_ID,
      imageId: originalImageId,
      operationId: '9'.repeat(32)
    }), { code: 'GALLERY_MUTATION_BUSY' });
  } finally {
    release();
    await deletion;
  }
});

test('unavailable fallback retires every existing lifecycle output subjournal before settling',
  async (t) => {
    for (const stage of [
      'after_lifecycle_output_candidate_sync',
      'after_lifecycle_output_detach',
      'after_lifecycle_output_namespace'
    ]) {
      for (const blobState of ['missing', 'corrupt']) {
        await t.test(`${stage}:${blobState}`, async (context) => {
          const fixture = await makeProject();
          context.after(() => rm(fixture.root, { recursive: true, force: true }));
          const originalImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
            .assets[0].currentImageId;
          const revision = await registerPrimaryRevision(
            fixture,
            originalImageId,
            `unavailable-existing-output-${stage}-${blobState}`,
            '2026-08-30T02:01:00.000Z'
          );
          await fixture.service.setCurrent({
            projectId: PROJECT_ID,
            imageId: revision.childImageId,
            operationId: createHash('sha256')
              .update(`${stage}:${blobState}`).digest('hex').slice(0, 32)
          });
          const receipt = JSON.parse(await readFile(join(
            fixture.root, '.ka', 'state', 'gallery', 'receipts', `${originalImageId}.json`
          ), 'utf8'));
          const blobPath = join(fixture.root, ...receipt.blobPath.split('/'));
          const crashing = fixture.createService({
            lifecycleFault: async (candidate) => {
              if (candidate !== stage) return;
              const error = new Error(`crash:${stage}:${blobState}`);
              error.simulateProcessCrash = true;
              throw error;
            }
          });
          await assert.rejects(crashing.deleteImages({
            projectId: PROJECT_ID,
            imageId: revision.childImageId,
            scope: 'branch'
          }), new RegExp(`crash:${stage}:${blobState}`, 'u'));
          if (blobState === 'missing') {
            await rm(blobPath, { force: true });
            if (stage === 'after_lifecycle_output_namespace') {
              await rm(fixture.primaryAbsolute, { force: true });
            }
          }
          else await writeFile(blobPath, Buffer.from(`corrupt:${stage}`));

          const recovered = await fixture.createService().list({
            projectId: PROJECT_ID,
            refresh: true
          });
          assert.equal(recovered.assets[0].currentImageId, originalImageId);
          const currentState = JSON.parse(await readFile(join(
            fixture.root, '.ka', 'state', 'gallery', 'current.json'
          ), 'utf8'));
          assert.equal(currentState.missingOutputByGroup[revision.registered.groupId], originalImageId);
          await assert.rejects(access(fixture.primaryAbsolute), { code: 'ENOENT' });
          await assert.rejects(access(join(
            fixture.root, '.ka', 'state', 'gallery', 'lifecycle-publication.v1.json'
          )), { code: 'ENOENT' });
          const names = await readdir(dirname(fixture.primaryAbsolute));
          assert.equal(names.some((name) => name.includes('.gallery-lifecycle')), false);
          assert.equal(names.some((name) => name.includes('.gallery-owned-')), false);
        });
      }
    }
  });

test('bound external restore replays its projected current and original stable path after purge',
  async (t) => {
    const fixture = await makeProject();
    t.after(() => rm(fixture.root, { recursive: true, force: true }));
    const originalImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
      .assets[0].currentImageId;
    const importId = 'fedcba0987654321fedcba0987654321';
    const stagedPath = '.ka/state/gallery/import-staging/projected-restore.png';
    await writePng(fixture.root, stagedPath, DERIVED_PNG);
    const imported = await fixture.service.importExternalImage({
      projectId: PROJECT_ID,
      importId,
      sourceName: 'projected-restore.png',
      normalizedSourcePath: stagedPath
    });
    await fixture.service.bindExternalAsset({
      projectId: PROJECT_ID,
      externalAssetId: `external-${importId}`,
      target: {
        assetKey: ASSET_KEY,
        assetType: 'characters',
        assetId: ASSET_ID,
        assetName: ASSET_NAME
      }
    });
    await fixture.service.setCurrent({
      projectId: PROJECT_ID,
      imageId: imported.imageId,
      operationId: '8'.repeat(32)
    });
    const primaryGroupId = (await fixture.service.listImageGroups({
      projectId: PROJECT_ID,
      assetId: ASSET_ID
    })).groups.find((group) => group.groupType === 'primary').groupId;
    const originalDeletion = await fixture.service.deleteImages({
      projectId: PROJECT_ID,
      imageId: originalImageId,
      scope: 'branch'
    });
    await fixture.service.permanentlyDeleteTrash({
      projectId: PROJECT_ID,
      deletionId: originalDeletion.deletionId
    });
    const deleted = await fixture.service.deleteImages({
      projectId: PROJECT_ID,
      imageId: imported.imageId,
      scope: 'asset'
    });
    const crashing = fixture.createService({
      lifecycleFault: async (stage) => {
        if (stage !== 'after_restore_trash_persist') return;
        const error = new Error('crash:projected-bound-restore');
        error.simulateProcessCrash = true;
        throw error;
      }
    });
    await assert.rejects(crashing.restoreTrash({
      projectId: PROJECT_ID,
      deletionId: deleted.deletionId
    }), /crash:projected-bound-restore/u);

    const restarted = fixture.createService();
    const gallery = await restarted.list({ projectId: PROJECT_ID, refresh: true });
    assert.equal(gallery.assets[0].currentImageId, imported.imageId);
    const currentState = JSON.parse(await readFile(join(
      fixture.root, '.ka', 'state', 'gallery', 'current.json'
    ), 'utf8'));
    assert.equal(currentState.currentByGroup[primaryGroupId], imported.imageId);
    assert.equal(currentState.outputByGroup[primaryGroupId], PRIMARY_PATH);
    assert.deepEqual(await readFile(fixture.primaryAbsolute), DERIVED_PNG);
  });

test('receipt-store crash never content-claims a same-byte replacement source on rebuild', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const primaryImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
    .assets[0].currentImageId;
  const childImageId = imageId('receipt-store-same-byte-source-replacement');
  const receipt = derivedReceipt({
    parentImageId: primaryImageId,
    childImageId,
    originKind: 'derivation',
    createdAt: '2026-08-30T02:01:00.000Z'
  });
  const sourcePath = await writePng(fixture.root, receipt.source.path, DERIVED_PNG);
  const crashing = fixture.createService({
    registrationFault: async (stage) => {
      if (stage !== 'after_receipt_store') return;
      const error = new Error('crash:receipt-store-source-owner');
      error.simulateProcessCrash = true;
      throw error;
    }
  });
  await assert.rejects(crashing.registerReceipt({ projectId: PROJECT_ID, receipt }),
    /crash:receipt-store-source-owner/u);
  await rm(sourcePath);
  await writeFile(sourcePath, DERIVED_PNG);
  const externalIdentity = await lstat(sourcePath);

  const restarted = fixture.createService();
  await restarted.list({ projectId: PROJECT_ID, refresh: true });
  await restarted.deleteImages({
    projectId: PROJECT_ID,
    imageId: childImageId,
    scope: 'branch'
  });
  const retained = await lstat(sourcePath);
  assert.equal(retained.dev, externalIdentity.dev);
  assert.equal(retained.ino, externalIdentity.ino);
  assert.deepEqual(await readFile(sourcePath), DERIVED_PNG);
});

test('owned removal journals exact acquisition before its compatibility crash seam', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const currentImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
    .assets[0].currentImageId;
  const crashing = fixture.createService({
    lifecycleFault: async (stage) => {
      if (stage !== 'after_owned_remove_anchor_create') return;
      const error = new Error('crash:journaled-owned-acquisition');
      error.simulateProcessCrash = true;
      throw error;
    }
  });
  await assert.rejects(crashing.deleteImages({
    projectId: PROJECT_ID,
    imageId: currentImageId,
    scope: 'asset'
  }), /crash:journaled-owned-acquisition/u);
  const journal = JSON.parse(await readFile(join(
    fixture.root, '.ka', 'state', 'gallery', 'lifecycle-publication.v1.json'
  ), 'utf8'));
  assert.equal(journal.ownedRemoval.phase, 'acquiring');
  const names = await readdir(dirname(fixture.primaryAbsolute));
  assert.equal(names.some((name) => name.endsWith('.gallery-owned-remove')), false);
  assert.deepEqual(await readFile(fixture.primaryAbsolute), PRIMARY_PNG);

  assert.deepEqual(
    (await fixture.createService().list({ projectId: PROJECT_ID, refresh: true })).assets,
    []
  );
  await assert.rejects(access(fixture.primaryAbsolute), { code: 'ENOENT' });
});

test('active trash suppression treats Windows casing aliases as one output namespace', {
  skip: process.platform !== 'win32'
}, async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const currentImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
    .assets[0].currentImageId;
  await rm(fixture.primaryAbsolute);
  await writeFile(fixture.primaryAbsolute, DERIVED_PNG);
  await fixture.service.deleteImages({
    projectId: PROJECT_ID,
    imageId: currentImageId,
    scope: 'asset'
  });
  const casingAlias = join(
    dirname(fixture.primaryAbsolute),
    `${ASSET_ID.toLowerCase()}_${ASSET_NAME}.PNG`
  );
  await rename(fixture.primaryAbsolute, casingAlias);

  const restarted = fixture.createService();
  assert.deepEqual(
    (await restarted.list({ projectId: PROJECT_ID, refresh: true })).assets,
    []
  );
  assert.deepEqual(await readFile(casingAlias), DERIVED_PNG);
});
