import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { createGalleryService } from '../src/server/gallery-service.mjs';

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

  const deletedCurrent = await fixture.service.deleteImages({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    scope: 'branch'
  });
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
    'after_lifecycle_output_backup_namespace_unjournaled',
    'after_lifecycle_output_detach',
    'after_lifecycle_output_namespace_unjournaled',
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
      if (stage === 'after_lifecycle_output_backup_namespace_unjournaled') {
        throw new Error('ordinary-backup-publication-failure');
      }
    }
  });
  await assert.rejects(failing.deleteImages({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    scope: 'branch'
  }), /ordinary-backup-publication-failure/u);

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
      if (stage === 'after_lifecycle_output_backup_namespace_unjournaled') {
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

test('restart consumes an exact output quarantine left by a delete crash', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const primaryImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
    .assets[0].currentImageId;
  const crashing = fixture.createService({
    lifecycleFault: async (stage) => {
      if (stage !== 'after_owned_remove_quarantine') return;
      const error = new Error('crash:owned-output-quarantine');
      error.simulateProcessCrash = true;
      throw error;
    }
  });
  await assert.rejects(crashing.deleteImages({
    projectId: PROJECT_ID,
    imageId: primaryImageId,
    scope: 'asset'
  }), /crash:owned-output-quarantine/u);
  await assert.rejects(access(fixture.primaryAbsolute), { code: 'ENOENT' });

  const restarted = fixture.createService();
  assert.equal((await restarted.list({ projectId: PROJECT_ID, refresh: true })).assets.length, 0);
  const outputNames = await readdir(dirname(fixture.primaryAbsolute));
  assert.equal(outputNames.some((name) => name.endsWith('.gallery-owned-remove')), false);
});

test('restart consumes journal-derived owned-remove acquire and delete namespaces', async (t) => {
  for (const stage of ['after_owned_remove_acquire_move', 'after_owned_remove_delete_move']) {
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

test('recovery leaves externally replaced owned-remove namespaces untouched', async (t) => {
  for (const [stage, suffix, targetRemains] of [
    ['after_owned_remove_anchor_create', 'remove', true],
    ['after_owned_remove_acquire_move', 'acquire', false],
    ['after_owned_remove_delete_move', 'delete', false]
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
    ['after_owned_remove_quarantine', 'remove', null],
    ['after_owned_remove_quarantine_identity', 'remove', PRIMARY_PNG],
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

test('owned output quarantine acquisition never overwrites a concurrent destination writer', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const gallery = await fixture.service.list({ projectId: PROJECT_ID });
  const currentImageId = gallery.assets[0].currentImageId;
  const external = Buffer.from('concurrent quarantine writer');
  let quarantinePath;
  const failing = fixture.createService({
    lifecycleFault: async (stage) => {
      if (stage !== 'before_owned_remove_quarantine_move') return;
      const journal = JSON.parse(await readFile(join(
        fixture.root, '.ka', 'state', 'gallery', 'lifecycle-publication.v1.json'
      ), 'utf8'));
      const ownership = Object.values(journal.outputOwnershipByGroup)[0];
      const token = createHash('sha256')
        .update(JSON.stringify(ownership.identity)).digest('hex').slice(0, 24);
      quarantinePath = join(dirname(fixture.primaryAbsolute), `.${token}.gallery-owned-remove`);
      await writeFile(quarantinePath, external);
    }
  });

  await assert.rejects(failing.deleteImages({
    projectId: PROJECT_ID,
    imageId: currentImageId,
    scope: 'asset'
  }), { code: 'GALLERY_DELETE_OUTPUT_CONFLICT' });
  assert.deepEqual(await readFile(fixture.primaryAbsolute), PRIMARY_PNG);
  assert.deepEqual(await readFile(quarantinePath), external);
});

test('logical delete preserves an overwritten or invalid delivery source it no longer owns', async (t) => {
  for (const [label, replacement] of [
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

  const restarted = fixture.createService();
  await assert.rejects(restarted.list({ projectId: PROJECT_ID, refresh: true }), {
    code: 'GALLERY_DELETE_OUTPUT_CONFLICT'
  });
  assert.deepEqual(await readFile(fixture.primaryAbsolute), PRIMARY_PNG);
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

test('candidate recovery rejects a same-bytes replacement with a different file identity', async (t) => {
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
  const crashing = fixture.createService({
    lifecycleFault: async (stage) => {
      if (stage !== 'after_lifecycle_output_candidate_sync') return;
      const journalPath = join(
        fixture.root, '.ka', 'state', 'gallery', 'lifecycle-publication.v1.json'
      );
      const journal = JSON.parse(await readFile(journalPath, 'utf8'));
      const candidatePath = join(fixture.root, ...journal.output.candidatePath.split('/'));
      const bytes = await readFile(candidatePath);
      await rm(candidatePath);
      await writeFile(candidatePath, bytes);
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

  await assert.rejects(fixture.createService().list({ projectId: PROJECT_ID }), {
    code: 'GALLERY_DELETE_OUTPUT_CONFLICT'
  });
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

test('copy publication recovery rejects a same-bytes target without candidate provenance', async (t) => {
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
      if (stage !== 'after_lifecycle_output_namespace_unjournaled') return;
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
  await assert.rejects(restarted.list({ projectId: PROJECT_ID, refresh: true }), {
    code: 'GALLERY_DELETE_OUTPUT_CONFLICT'
  });
  assert.deepEqual(await readFile(fixture.primaryAbsolute), PRIMARY_PNG);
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

test('lifecycle detachment never moves a concurrently replaced stable-output source', async (t) => {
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

  await assert.rejects(failing.deleteImages({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    scope: 'branch'
  }), (error) => ['GALLERY_DELETE_OUTPUT_CONFLICT', 'GALLERY_IMAGE_CHANGED'].includes(error?.code));
  assert.deepEqual(await readFile(fixture.primaryAbsolute), external);
  const restarted = fixture.createService();
  await assert.rejects(restarted.list({ projectId: PROJECT_ID, refresh: true }), {
    code: 'GALLERY_DELETE_OUTPUT_CONFLICT'
  });
  assert.deepEqual(await readFile(fixture.primaryAbsolute), external);
});

test('copy publication never moves a concurrently replaced candidate source', async (t) => {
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
  const failing = fixture.createService({
    lifecycleFault: async (stage) => {
      if (stage !== 'before_lifecycle_output_namespace_move') return;
      const journal = JSON.parse(await readFile(join(
        fixture.root, '.ka', 'state', 'gallery', 'lifecycle-publication.v1.json'
      ), 'utf8'));
      candidatePath = join(fixture.root, ...journal.output.candidatePath.split('/'));
      await rm(candidatePath);
      await writeFile(candidatePath, DERIVED_PNG);
    }
  });

  await assert.rejects(failing.deleteImages({
    projectId: PROJECT_ID,
    imageId: revision.childImageId,
    scope: 'branch'
  }), (error) => ['GALLERY_DELETE_OUTPUT_CONFLICT', 'GALLERY_IMAGE_CHANGED'].includes(error?.code));
  assert.deepEqual(await readFile(candidatePath), DERIVED_PNG);
  const restarted = fixture.createService();
  await assert.rejects(
    restarted.list({ projectId: PROJECT_ID, refresh: true }),
    (error) => ['GALLERY_DELETE_OUTPUT_CONFLICT', 'GALLERY_IMAGE_CHANGED'].includes(error?.code)
  );
  assert.deepEqual(await readFile(candidatePath), DERIVED_PNG);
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
