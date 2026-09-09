import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createGalleryService } from '../src/server/gallery-service.mjs';
import { createGalleryRevisionService } from '../src/server/gallery-revision-service.mjs';
import { getImageRevisionPaths } from '../engine/scripts/lib/image-revision/paths.mjs';
import { readImageRevisionQueue } from '../engine/scripts/lib/image-revision/queue-store.mjs';
import { makeGalleryReceipt, writeGalleryReceiptImmutable } from '../engine/scripts/lib/image-revision/receipt-contracts.mjs';
import { makeEmptyImageRevisionProgress, validateImageRevisionProgress } from '../engine/scripts/lib/image-revision/progress-contracts.mjs';
import { PROJECT_STORAGE_LAYOUT_VERSION, PROJECT_STORAGE_LAYOUT_MARKER_OWNER } from '../engine/scripts/lib/project-storage-layout.mjs';
import { restoreExternalRevisionFamilies } from '../src/server/gallery/external-revision-identity.mjs';
import { readReceiptFile } from '../src/server/gallery/receipt-loader.mjs';
import { listSafeFiles } from '../src/server/gallery/persistence.mjs';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const hash = (value) => createHash('sha256').update(value).digest('hex');
const snapshot = { sha256: hash(PNG), size: PNG.length, width: 1, height: 1 };
const put = async (root, path, content) => {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content);
};
const target = (id) => ({ assetId: id, assetKey: `characters:${id}`, assetType: 'characters', assetName: 'A' });

for (const mode of ['image_edit', 'prompt_redraw']) for (const legacy of [false, true]) {
  for (const formalImage of [false, true]) test(`${mode}: ${legacy ? 'legacy recovery' : 'new receipt'}, formal main=${formalImage}`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'gallery-external-revision-'));
    try {
      await put(root, 'cache/.layout.json', JSON.stringify({ owner: PROJECT_STORAGE_LAYOUT_MARKER_OWNER, version: PROJECT_STORAGE_LAYOUT_VERSION }));
      const options = { resolveProjectRoot: async () => root };
      let gallery = createGalleryService(options);
      if (formalImage) {
        const sourcePath = '输出/资产图/角色/CHAR-001-EP1_A.png';
        await put(root, sourcePath, PNG);
        await gallery.registerReceipt({ projectId: 'p', receipt: { imageId: 'img-' + hash('formal'),
          ...target('CHAR-001-EP1'), sourcePath, originKind: 'generation', backend: 'builtin',
          status: 'current', prompt: 'p', promptSource: 'exact' } });
      }
      const importId = '0123456789abcdef0123456789abcdef';
      const externalAssetId = `external-${importId}`;
      await put(root, '.ka/state/gallery/import-staging/a.png', PNG);
      const parent = await gallery.importExternalImage({ projectId: 'p', importId, sourceName: 'a.png',
        normalizedSourcePath: '.ka/state/gallery/import-staging/a.png' });
      await gallery.bindExternalAsset({ projectId: 'p', externalAssetId, target: target('CHAR-001-EP1') });
      // Model the old enqueue behavior, then use the real queue and worker publisher.
      const sourceGallery = legacy ? { ...gallery, getRevisionSources: async (request) =>
        (await gallery.getRevisionSources(request)).map((source) => ({ ...source, binding: null })) } : gallery;
      const revision = createGalleryRevisionService({ galleryService: sourceGallery,
        resolveProjectRoot: async () => root, materializeProjectRuntime: async () => {},
        preparePromptRedraw: async () => ({ submittedPrompt: 'prepared prompt', source: 'reconstructed_from_image', diff: 'change' }) });
      const batch = await revision.createBatch({ projectId: 'p', imageIds: [parent.imageId],
        instruction: 'change background', mode, requestId: randomUUID().replaceAll('-', '') });
      const paths = getImageRevisionPaths(root);
      let item;
      for (let attempt = 0; attempt < 200; attempt++) {
        item = (await readImageRevisionQueue(paths)).items.find((value) => value.batchId === batch.batchId);
        if (mode !== 'prompt_redraw' || item.preparation.status === 'ready') break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      if (mode === 'prompt_redraw') assert.equal(item.preparation.status, 'ready');
      assert.equal(item.assetId, legacy ? 'CHAR-001-EP1' : externalAssetId);
      await put(root, item.outputPath, PNG);
      const now = new Date().toISOString();
      const receipt = makeGalleryReceipt({ item, sourceSnapshot: snapshot, outputSnapshot: snapshot, usedPrompt: item.effectivePrompt, createdAt: now });
      const published = await writeGalleryReceiptImmutable(paths, receipt);
      const receiptPath = join(root, '.ka/state/gallery/receipts', `${item.imageId}.json`);
      const immutable = await readFile(receiptPath);
      const progress = makeEmptyImageRevisionProgress();
      progress.updatedAt = now;
      progress.items[item.imageId] = { status: 'completed', backend: 'builtin', batchId: item.batchId,
        imageId: item.imageId, inputFingerprint: item.inputFingerprint, sourceSha256: item.sourceSha256,
        outputPath: item.outputPath, attempts: 1, error: '', updatedAt: now, completedAt: now,
        file: snapshot, galleryReceiptPath: published.path, finalizationToken: randomUUID() };
      validateImageRevisionProgress(progress);
      await writeFile(paths.progressPath, JSON.stringify(progress));
      if (legacy) {
        // Persist the old projection, including the binding change which used
        // to make every subsequent gallery read fail when no formal main exists.
        const oldGallery = createGalleryService({ ...options, dependencies: {
          loadReceipts: async (projectRoot, galleryPaths, settings) => new Map(
            (await Promise.all((await listSafeFiles(projectRoot, galleryPaths.receipts))
              .map((file) => readReceiptFile(projectRoot, file, settings))))
              .filter(Boolean).map((value) => [value.imageId, value]))
        } });
        await oldGallery.list({ projectId: 'p', refresh: true });
        // Construct the historical half-commit directly: the repaired unbind
        // API must no longer be expected to reproduce that old failure.
        const currentPath = join(root, '.ka/state/gallery/current.json');
        const oldCurrent = await readFile(currentPath);
        const bindingPath = join(root, '.ka/state/gallery/binding-state.v1.json');
        const oldBindings = JSON.parse(await readFile(bindingPath, 'utf8'));
        assert.ok(oldBindings.bindings.some((value) => value.externalAssetKey === `external:${externalAssetId}`));
        oldBindings.bindings = oldBindings.bindings.filter((value) => value.externalAssetKey !== `external:${externalAssetId}`);
        await writeFile(bindingPath, JSON.stringify(oldBindings));
        assert.deepEqual(await readFile(currentPath), oldCurrent);
        const indexPath = join(root, '.ka/state/gallery/index.json');
        const oldIndex = JSON.parse(await readFile(indexPath, 'utf8'));
        await writeFile(indexPath, JSON.stringify({ ...oldIndex, version: 6 }));
        gallery = createGalleryService(options);
      }
      const assertChild = async (assetId) => {
        const state = await gallery.list({ projectId: 'p', refresh: true });
        const asset = state.assets.find((value) => value.versions.some((v) => v.imageId === item.imageId));
        assert.equal(asset.assetId, assetId);
        assert.equal(asset.versions.find((v) => v.imageId === item.imageId).lineageStatus, 'ok');
        const source = await gallery.getRevisionSource({ projectId: 'p', imageId: item.imageId });
        assert.equal(source.assetId, externalAssetId);
        assert.equal(source.effectiveAssetId, assetId);
        const styles = (await gallery.listStyles({ projectId: 'p' })).styles;
        const family = styles.find((style) => style.images.some((image) => image.imageId === parent.imageId));
        assert.ok(family.images.some((image) => image.imageId === item.imageId));
        assert.equal(family.firstFormalBinding, null);
        assert.equal(family.images.find((image) => image.imageId === item.imageId).parentImageId, parent.imageId);
        return family.galleryStyleId;
      };
      const galleryStyleId = await assertChild(legacy ? externalAssetId : 'CHAR-001-EP1');
      await gallery.bindExternalAsset({ projectId: 'p', externalAssetId, target: target('CHAR-002-EP1') });
      assert.equal(await assertChild('CHAR-002-EP1'), galleryStyleId);
      await gallery.unbindExternalAsset({ projectId: 'p', externalAssetId });
      gallery = createGalleryService(options);
      assert.equal(await assertChild(externalAssetId), galleryStyleId);
      await gallery.setCurrent({ projectId: 'p', imageId: item.imageId, operationId: randomUUID().replaceAll('-', '') });
      const deleted = await gallery.deleteImages({ projectId: 'p', imageId: item.imageId, scope: 'branch' });
      await gallery.restoreTrash({ projectId: 'p', deletionId: deleted.deletionId });
      assert.equal(await assertChild(externalAssetId), galleryStyleId);
      assert.deepEqual(await readFile(receiptPath), immutable);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}

test('external recovery follows multiple generations and leaves unproved or cyclic ancestry alone', () => {
  const root = { imageId: 'root', assetKey: 'external:e', assetId: 'e', assetType: 'external', assetName: 'E', originKind: 'external_import' };
  const child = { imageId: 'child', parentImageId: 'root', assetKey: 'characters:a', assetType: 'characters', backend: 'builtin', originKind: 'revision', inputFingerprint: 'proof' };
  const grandchild = { ...child, imageId: 'grandchild', parentImageId: 'child' };
  const cycle = { ...child, imageId: 'cycle', parentImageId: 'cycle' };
  const missing = { ...child, imageId: 'missing', parentImageId: 'absent' };
  const unproved = { ...child, imageId: 'unproved', inputFingerprint: '' };
  const receipts = new Map([grandchild, cycle, missing, unproved, child, root].map((value) => [value.imageId, value]));
  const restored = restoreExternalRevisionFamilies(receipts);
  assert.equal(restored.get('grandchild').assetKey, root.assetKey);
  for (const value of [cycle, missing, unproved]) assert.equal(restored.get(value.imageId), value);
  assert.equal(receipts.get('child'), child);
});
