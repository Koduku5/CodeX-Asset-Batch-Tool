import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  access, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { createGalleryService } from '../src/server/gallery-service.mjs';

const PRIMARY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);
const ALTERNATE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
  'base64'
);
const PROJECT_ID = 'gallery-terminal-ownership';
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
  const root = await mkdtemp(join(tmpdir(), 'ka-gallery-terminal-ownership-'));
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
  const createService = (dependencies = {}) => createGalleryService({
    resolveProjectRoot: async () => ({ rootPath: root }),
    clock: () => new Date('2026-08-30T02:00:00.000Z'),
    dependencies
  });
  return { root, primaryAbsolute, service: createService(), createService };
};

const registerPrimaryRevision = async (
  fixture,
  parentImageId,
  seed,
  { bytes = ALTERNATE_PNG, service = fixture.service } = {}
) => {
  const childImageId = imageId(seed);
  const outputPath = `输出/资产图/返修/角色/${ASSET_ID}/${childImageId}.png`;
  await writePng(fixture.root, outputPath, bytes);
  const registered = await service.registerReceipt({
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
      sourceFile: {
        path: PRIMARY_PATH,
        sha256: sha256(PRIMARY_PNG),
        size: PRIMARY_PNG.length
      },
      file: {
        sha256: sha256(bytes),
        size: bytes.length,
        width: 1,
        height: 1
      },
      createdAt: '2026-08-30T02:01:00.000Z'
    }
  });
  return { childImageId, registered };
};

const currentState = (root) => readFile(join(
  root, '.ka', 'state', 'gallery', 'current.json'
), 'utf8').then(JSON.parse);

const rootPrimaryReceipt = (rootImageId, {
  assetId = ASSET_ID,
  assetName = ASSET_NAME,
  assetKey = ASSET_KEY,
  outputPath = PRIMARY_PATH
} = {}) => ({
  version: 1,
  imageId: rootImageId,
  assetKey,
  assetId,
  assetName,
  assetType: 'characters',
  parentImageId: null,
  backend: 'builtin',
  status: 'current',
  outputPath,
  usedPrompt: '首版主图提示词',
  promptSource: 'exact',
  revisionInstruction: '',
  inputFingerprint: sha256(Buffer.from(rootImageId)),
  file: {
    sha256: sha256(PRIMARY_PNG),
    size: PRIMARY_PNG.length,
    width: 1,
    height: 1
  },
  createdAt: '2026-08-30T02:01:00.000Z'
});

test('terminal owned retraction deletion preserves a recreated public writer on restart', async (t) => {
  for (const [label, replacement] of [
    ['same-byte', PRIMARY_PNG],
    ['different-byte', ALTERNATE_PNG],
    ['invalid', Buffer.from('external invalid stable output')]
  ]) {
    await t.test(label, async (context) => {
      const fixture = await makeProject();
      context.after(() => rm(fixture.root, { recursive: true, force: true }));
      const originalImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
        .assets[0].currentImageId;
      const revision = await registerPrimaryRevision(
        fixture, originalImageId, `terminal-retraction-${label}`
      );
      await fixture.service.setCurrent({
        projectId: PROJECT_ID,
        imageId: revision.childImageId,
        operationId: createHash('sha256').update(`terminal-${label}`).digest('hex').slice(0, 32)
      });

      let crossedRetraction = false;
      let replacementIdentity;
      const crashing = fixture.createService({
        lifecycleFault: async (stage) => {
          if (stage === 'after_lifecycle_output_target_identity_journaled') {
            throw new Error(`trigger:terminal-retraction-${label}`);
          }
          if (stage === 'after_lifecycle_output_retract_journal') crossedRetraction = true;
          if (stage !== 'after_owned_remove_acquire_delete_unjournaled' || !crossedRetraction) return;
          await writeFile(fixture.primaryAbsolute, replacement);
          replacementIdentity = await lstat(fixture.primaryAbsolute);
          const error = new Error(`crash:terminal-retraction-${label}`);
          error.simulateProcessCrash = true;
          throw error;
        }
      });
      await assert.rejects(crashing.deleteImages({
        projectId: PROJECT_ID,
        imageId: revision.childImageId,
        scope: 'branch'
      }), new RegExp(`crash:terminal-retraction-${label}`, 'u'));

      const restarted = fixture.createService();
      const gallery = await restarted.list({ projectId: PROJECT_ID, refresh: true });
      assert.equal(gallery.assets[0].currentImageId, originalImageId);
      assert.deepEqual(await readFile(fixture.primaryAbsolute), replacement);
      const retained = await lstat(fixture.primaryAbsolute);
      assert.equal(retained.dev, replacementIdentity.dev);
      assert.equal(retained.ino, replacementIdentity.ino);
      const state = await currentState(fixture.root);
      assert.equal(state.outputIdentityByGroup[revision.registered.groupId], undefined);
      assert.equal(state.unownedOutputByGroup[revision.registered.groupId], originalImageId);
      await assert.rejects(access(join(
        fixture.root, '.ka', 'state', 'gallery', 'lifecycle-publication.v1.json'
      )), { code: 'ENOENT' });
    });
  }
});

test('first rebuild after receipt-store crash never content-claims a replacement primary output', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-gallery-first-output-owner-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const firstAssetId = 'CHAR-NEW-PRIMARY';
  const firstAssetName = '首版接管';
  const firstAssetKey = `characters:${firstAssetId}`;
  const firstOutputPath = `输出/资产图/角色/${firstAssetId}_${firstAssetName}.png`;
  const primaryAbsolute = join(root, ...firstOutputPath.split('/'));
  const createService = (dependencies = {}) => createGalleryService({
    resolveProjectRoot: async () => ({ rootPath: root }),
    clock: () => new Date('2026-08-30T02:00:00.000Z'),
    dependencies
  });
  const rootImageId = imageId('receipt-store-primary-replacement');
  const replacementCandidate = join(root, '.external-primary-replacement.png');
  let replacementIdentity;
  const crashing = createService({
    registrationFault: async (stage) => {
      if (stage !== 'after_receipt_store') return;
      await rm(primaryAbsolute);
      await rename(replacementCandidate, primaryAbsolute);
      replacementIdentity = await lstat(primaryAbsolute, { bigint: true });
      const error = new Error('crash:first-primary-output-owner');
      error.simulateProcessCrash = true;
      throw error;
    }
  });
  // Prime this instance before the PNG exists so registration, rather than a
  // historical scan, creates the first formal receipt.
  assert.deepEqual((await crashing.list({ projectId: PROJECT_ID })).assets, []);
  await writePng(root, firstOutputPath, PRIMARY_PNG);
  const originalIdentity = await lstat(primaryAbsolute, { bigint: true });
  await writeFile(replacementCandidate, PRIMARY_PNG);
  const candidateIdentity = await lstat(replacementCandidate, { bigint: true });
  assert.notEqual(candidateIdentity.ino, originalIdentity.ino);
  await assert.rejects(crashing.registerReceipt({
    projectId: PROJECT_ID,
    receipt: rootPrimaryReceipt(rootImageId, {
      assetId: firstAssetId,
      assetName: firstAssetName,
      assetKey: firstAssetKey,
      outputPath: firstOutputPath
    })
  }), /crash:first-primary-output-owner/u);
  const handoff = await currentState(root);
  assert.equal(handoff.primaryGroupByAsset[firstAssetKey], undefined);
  assert.ok(handoff.sourceIdentityByImageId[rootImageId]);

  const restarted = createService();
  const gallery = await restarted.list({ projectId: PROJECT_ID, refresh: true });
  assert.equal(gallery.assets[0].currentImageId, rootImageId);
  const state = await currentState(root);
  const groupId = state.primaryGroupByAsset[firstAssetKey];
  assert.equal(state.outputIdentityByGroup[groupId], undefined);
  assert.equal(state.unownedOutputByGroup[groupId], rootImageId);

  const deleted = await restarted.deleteImages({
    projectId: PROJECT_ID,
    imageId: rootImageId,
    scope: 'asset'
  });
  assert.equal(deleted.deletedCount, 1);
  assert.deepEqual((await restarted.list({ projectId: PROJECT_ID })).assets, []);
  const retained = await lstat(primaryAbsolute, { bigint: true });
  assert.equal(retained.dev, replacementIdentity.dev);
  assert.equal(retained.ino, replacementIdentity.ino);
  assert.deepEqual(await readFile(primaryAbsolute), PRIMARY_PNG);
});

test('same-content primary fallback retains only an exact stable-output owner', async (t) => {
  await t.test('known owner keeps its published identity and remains mutable', async (context) => {
    const fixture = await makeProject();
    context.after(() => rm(fixture.root, { recursive: true, force: true }));
    const originalImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
      .assets[0].currentImageId;
    const revision = await registerPrimaryRevision(
      fixture, originalImageId, 'same-content-owned-fallback', { bytes: PRIMARY_PNG }
    );
    await fixture.service.setCurrent({
      projectId: PROJECT_ID,
      imageId: revision.childImageId,
      operationId: '1'.repeat(32)
    });
    const beforeDelete = await currentState(fixture.root);
    const ownedIdentity = beforeDelete.outputIdentityByGroup[revision.registered.groupId];
    assert.ok(ownedIdentity);

    const deleted = await fixture.service.deleteImages({
      projectId: PROJECT_ID,
      imageId: revision.childImageId,
      scope: 'branch'
    });
    assert.equal(deleted.deletedCount, 1);
    const afterFallback = await currentState(fixture.root);
    assert.equal(afterFallback.currentByGroup[revision.registered.groupId], originalImageId);
    assert.deepEqual(afterFallback.outputIdentityByGroup[revision.registered.groupId], ownedIdentity);
    assert.equal(afterFallback.unownedOutputByGroup[revision.registered.groupId], undefined);

    const restarted = fixture.createService();
    assert.equal((await restarted.list({ projectId: PROJECT_ID, refresh: true }))
      .assets[0].currentImageId, originalImageId);
    const next = await registerPrimaryRevision(
      fixture,
      originalImageId,
      'same-content-owned-next-current',
      { bytes: ALTERNATE_PNG, service: restarted }
    );
    await restarted.setCurrent({
      projectId: PROJECT_ID,
      imageId: next.childImageId,
      operationId: '2'.repeat(32)
    });
    assert.deepEqual(await readFile(fixture.primaryAbsolute), ALTERNATE_PNG);
    await restarted.deleteImages({
      projectId: PROJECT_ID,
      imageId: next.childImageId,
      scope: 'asset'
    });
    await assert.rejects(access(fixture.primaryAbsolute), { code: 'ENOENT' });
  });

  await t.test('same-byte external replacement stays unowned across restart and delete', async (context) => {
    const fixture = await makeProject();
    context.after(() => rm(fixture.root, { recursive: true, force: true }));
    const originalImageId = (await fixture.service.list({ projectId: PROJECT_ID }))
      .assets[0].currentImageId;
    const revision = await registerPrimaryRevision(
      fixture, originalImageId, 'same-content-external-fallback', { bytes: PRIMARY_PNG }
    );
    await fixture.service.setCurrent({
      projectId: PROJECT_ID,
      imageId: revision.childImageId,
      operationId: '3'.repeat(32)
    });
    const externalCandidate = join(fixture.root, '.external-stable-output.png');
    await writeFile(externalCandidate, PRIMARY_PNG);
    await rm(fixture.primaryAbsolute);
    await rename(externalCandidate, fixture.primaryAbsolute);
    const externalIdentity = await lstat(fixture.primaryAbsolute, { bigint: true });

    await fixture.service.deleteImages({
      projectId: PROJECT_ID,
      imageId: revision.childImageId,
      scope: 'branch'
    });
    const afterFallback = await currentState(fixture.root);
    assert.equal(afterFallback.outputIdentityByGroup[revision.registered.groupId], undefined);
    assert.equal(
      afterFallback.unownedOutputByGroup[revision.registered.groupId], originalImageId
    );
    const restarted = fixture.createService();
    assert.equal((await restarted.list({ projectId: PROJECT_ID, refresh: true }))
      .assets[0].currentImageId, originalImageId);
    await restarted.deleteImages({
      projectId: PROJECT_ID,
      imageId: originalImageId,
      scope: 'asset'
    });
    const retained = await lstat(fixture.primaryAbsolute, { bigint: true });
    assert.equal(retained.dev, externalIdentity.dev);
    assert.equal(retained.ino, externalIdentity.ino);
    assert.deepEqual(await readFile(fixture.primaryAbsolute), PRIMARY_PNG);
  });
});
