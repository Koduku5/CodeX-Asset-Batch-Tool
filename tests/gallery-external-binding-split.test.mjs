import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGalleryService } from '../src/server/gallery-service.mjs';

const images = [
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC'
].map((value) => Buffer.from(value, 'base64'));
const target = { assetId: 'CHAR-001', assetKey: 'characters:CHAR-001', assetType: 'characters', assetName: '林舟' };

const setup = async (t, dependencies = {}) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-binding-split-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const options = { resolveProjectRoot: async () => root, dependencies };
  let gallery = createGalleryService(options);
  const imported = [];
  await mkdir(join(root, 'staging'));
  for (const [index, image] of images.entries()) {
    await writeFile(join(root, `staging/${index}.png`), image);
    const importId = String(index + 1).repeat(32);
    imported.push({ importId, ...await gallery.importExternalImage({ projectId: 'p', importId,
      sourceName: `${index}.png`, normalizedSourcePath: `staging/${index}.png`, target }) });
  }
  await gallery.setCurrent({ projectId: 'p', imageId: imported[1].imageId, operationId: 'abcdef0123456789abcdef0123456789' });
  return { root, options, imported, gallery };
};

test('splitting two bound external families preserves both pictures and the remaining adopted main across restart', async (t) => {
  let { root, options, imported, gallery } = await setup(t);
  const receiptBytes = await Promise.all(imported.map(({ imageId }) => readFile(join(root, `.ka/state/gallery/receipts/${imageId}.json`))));
  await gallery.unbindExternalAsset({ projectId: 'p', externalAssetId: `external-${imported[0].importId}` });
  gallery = createGalleryService(options);
  const state = await gallery.list({ projectId: 'p', refresh: true });
  assert.equal(state.assets.length, 2);
  assert.equal(state.assets.find((asset) => asset.assetId === target.assetId).currentImageId, imported[1].imageId);
  assert.equal(state.assets.find((asset) => asset.assetType === 'external').currentImageId, imported[0].imageId);
  const current = JSON.parse(await readFile(join(root, '.ka/state/gallery/current.json'), 'utf8'));
  assert.equal(new Set(Object.values(current.outputByGroup)).size, 2);
  for (const [index, item] of imported.entries()) {
    const group = Object.keys(current.currentByGroup).find((id) => current.currentByGroup[id] === item.imageId);
    assert.deepEqual(await readFile(join(root, current.outputByGroup[group])), images[index]);
    assert.deepEqual(await readFile(join(root, `.ka/state/gallery/receipts/${item.imageId}.json`)), receiptBytes[index]);
  }
  await gallery.bindExternalAsset({ projectId: 'p', externalAssetId: `external-${imported[0].importId}`, target });
  gallery = createGalleryService(options);
  const rebound = await gallery.list({ projectId: 'p', refresh: true });
  assert.equal(rebound.assets.length, 1);
  assert.equal(rebound.assets[0].currentImageId, imported[1].imageId);
  assert.equal(rebound.assets[0].versions.length, 2);
  await gallery.setCurrent({ projectId: 'p', imageId: imported[0].imageId, operationId: 'f'.repeat(32) });
  const selected = await gallery.list({ projectId: 'p', refresh: true });
  assert.equal(selected.assets[0].currentImageId, imported[0].imageId);
  const selectedCurrent = JSON.parse(await readFile(join(root, '.ka/state/gallery/current.json'), 'utf8'));
  assert.deepEqual(await readFile(join(root, Object.values(selectedCurrent.outputByGroup)[0])), images[0]);
});

test('an old half-written unbind recovers from saved adoption and immutable blobs without rewriting the occupied old path', async (t) => {
  const { root, options, imported } = await setup(t);
  const paths = join(root, '.ka/state/gallery');
  const oldCurrent = JSON.parse(await readFile(join(paths, 'current.json'), 'utf8'));
  const oldOutput = Object.values(oldCurrent.outputByGroup)[0];
  const beforeOutput = await readFile(join(root, oldOutput));
  const bindings = JSON.parse(await readFile(join(paths, 'binding-state.v1.json'), 'utf8'));
  bindings.bindings = bindings.bindings.filter((item) => item.externalAssetKey !== `external:external-${imported[0].importId}`);
  await writeFile(join(paths, 'binding-state.v1.json'), JSON.stringify(bindings));
  const state = await createGalleryService(options).list({ projectId: 'p', refresh: true });
  assert.equal(state.assets.length, 2);
  assert.equal(state.assets.find((asset) => asset.assetType === 'characters').currentImageId, imported[1].imageId);
  const current = JSON.parse(await readFile(join(paths, 'current.json'), 'utf8'));
  for (const [index, item] of imported.entries()) {
    const group = Object.keys(current.currentByGroup).find((id) => current.currentByGroup[id] === item.imageId);
    assert.deepEqual(await readFile(join(root, current.outputByGroup[group])), images[index]);
    assert.ok(current.outputIdentityByGroup[group]);
  }
  assert.deepEqual(await readFile(join(root, oldOutput)), beforeOutput);
});

for (const stage of ['after_binding_intent_commit', 'after_binding_state_commit', 'after_binding_current_commit']) {
  test(`binding recovery finishes ${stage} once and preserves both output pictures`, async (t) => {
    let armed = false;
    const { root, options, imported, gallery } = await setup(t, { bindingFault: async (point) => {
      if (armed && point === stage) { armed = false; throw new Error(`injected:${stage}`); }
    } });
    armed = true;
    await assert.rejects(gallery.unbindExternalAsset({ projectId: 'p', externalAssetId: `external-${imported[0].importId}` }), /injected:/);
    const restarted = createGalleryService(options);
    const recovered = await restarted.list({ projectId: 'p', refresh: true });
    assert.equal(recovered.assets.length, 2);
    const current = JSON.parse(await readFile(join(root, '.ka/state/gallery/current.json'), 'utf8'));
    for (const [index, item] of imported.entries()) {
      const group = Object.keys(current.currentByGroup).find((id) => current.currentByGroup[id] === item.imageId);
      assert.deepEqual(await readFile(join(root, current.outputByGroup[group])), images[index]);
    }
    assert.equal((await restarted.unbindExternalAsset({ projectId: 'p', externalAssetId: `external-${imported[0].importId}` })).idempotent, true);
    await assert.rejects(readFile(join(root, '.ka/state/gallery/binding-publication.v1.json')), { code: 'ENOENT' });
  });
}

test('failure while preparing a private output leaves the previous binding and adopted version usable', async (t) => {
  let armed = false;
  const { root, options, imported, gallery } = await setup(t, { bindingFault: async (point) => {
    if (armed && point === 'after_current_candidate_identity_marker_before_journal') {
      armed = false; throw new Error('injected:prepare');
    }
  } });
  armed = true;
  await assert.rejects(gallery.unbindExternalAsset({ projectId: 'p', externalAssetId: `external-${imported[0].importId}` }), /injected:prepare/);
  const state = await createGalleryService(options).list({ projectId: 'p', refresh: true });
  assert.equal(state.assets.length, 1);
  assert.equal(state.assets[0].currentImageId, imported[1].imageId);
  assert.equal(state.assets[0].versions.length, 2);
  const bindings = JSON.parse(await readFile(join(root, '.ka/state/gallery/binding-state.v1.json'), 'utf8'));
  assert.equal(bindings.bindings.length, 2);
});
