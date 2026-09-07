import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture, complete, revisedPng, png, hash, put } from './support/gallery-product-fixture.mjs';
import { readImageRevisionQueue } from '../engine/scripts/lib/image-revision/queue-store.mjs';

const identityInstruction = '保持小明的脸型、发型和身体比例';
import { prepareStyleFixture as prepare } from './support/gallery-style-fixture.mjs';

for (const projectKind of ["ordinary", "series", "external"]) for (const formal of [false, true]) {
  test(`${projectKind} ${formal ? 'formal' : 'free'} A → B → B2 adoption → C retains independent styles and exact references`, async (t) => {
    const f = await prepare(t, projectKind === "series", projectKind === "external");
    const initial = (await f.gallery.listStyles({ projectId: 'p' })).styles;
    const target = (name) => formal
      ? { kind: 'existing', galleryStyleId: initial.find((style) => style.name === name).galleryStyleId, identityInstruction }
      : { kind: 'free', name, description: `${name}外观`, identityInstruction };
    const derive = (imageId, name, requestId) => f.revisions().createDerivation({ projectId: 'p', imageIds: [imageId],
      target: target(name), instruction: `改为${name}，不保留旧衣服`, parameters: { aspectRatio: '2:3' }, requestId: requestId.repeat(32) });
    const b = await derive(f.imageId, '礼服', 'a');
    await assert.rejects(f.gallery.deleteImages({ projectId: 'p', imageId: f.imageId, scope: 'branch' }), { code: 'GALLERY_IMAGE_IN_USE' });
    await complete(f, b);
    const b1 = (await readImageRevisionQueue(f.root)).items[0];
    assert.equal(b1.parentImageId, null);
    assert.equal(b1.outputPurpose, 'primary');
    assert.equal(b1.targetSnapshot.formalAssetId, formal ? 'CHAR-002-EP1' : null);
    assert.equal(b1.assetId, formal ? 'CHAR-002-EP1' : b1.imageOwner.galleryStyleId);
    assert.match(b1.outputPath, /--[a-f0-9]{16}\/[^/]+--[a-f0-9]{16}\//u);
    assert.ok(!b1.effectivePrompt.includes('旧图校服说明'));
    assert.match(b1.effectivePrompt, /身份延续要求：保持小明/u);
    if (formal) assert.match(b1.effectivePrompt, /人工确认的礼服外观/u);
    const b2 = await f.revisions().createBatch({ projectId: 'p', imageIds: b.imageIds, instruction: '改为银色衣领', requestId: 'b'.repeat(32) });
    await complete(f, b2, revisedPng);
    let styleB = await f.gallery.getStyle({ projectId: 'p', galleryStyleId: b1.imageOwner.galleryStyleId });
    assert.equal(styleB.currentImageId, b.imageIds[0], 'repair stays a candidate');
    await f.gallery.setCurrent({ projectId: 'p', imageId: b2.imageIds[0], operationId: 'c'.repeat(32) });
    const c = await derive(b2.imageIds[0], '战损礼服', 'd');
    await complete(f, c);
    const queue = await readImageRevisionQueue(f.root);
    const c1 = queue.items.find((item) => item.imageId === c.imageIds[0]);
    assert.equal(c1.sourceReference.imageId, b2.imageIds[0]);
    assert.equal(c1.sourceReference.galleryStyleId, b1.imageOwner.galleryStyleId);
    assert.equal(c1.parentImageId, null);
    assert.equal(c1.sourceReference.sha256, hash(revisedPng));
    assert.equal(c1.outputPath.split('/').at(-3), b1.outputPath.split('/').at(-3));
    assert.match(c1.outputPath, /小明--/u);
    const styles = (await f.gallery.listStyles({ projectId: 'p' })).styles;
    styleB = styles.find((style) => style.galleryStyleId === b1.imageOwner.galleryStyleId);
    const styleC = styles.find((style) => style.galleryStyleId === c1.imageOwner.galleryStyleId);
    assert.equal(styles.find((style) => style.name === '校服').currentImageId, f.imageId);
    assert.equal(styleB.currentImageId, b2.imageIds[0]);
    assert.equal(styleC.currentImageId, c.imageIds[0]);
    assert.equal(styleB.entityId, styleC.entityId);
    assert.deepEqual(styleB.images.map((image) => image.imageId).sort(), [...b.imageIds, ...b2.imageIds].sort());
    assert.equal(styleB.images.find((image) => image.imageId === b2.imageIds[0]).parentImageId, b.imageIds[0]);
    const extra = await f.revisions().createDerivation({ projectId: 'p', imageIds: c.imageIds,
      presetId: 'character-turnaround', instruction: '战损礼服三视图', requestId: 'e'.repeat(32) });
    await complete(f, extra);
    assert.equal((await f.gallery.getStyle({ projectId: 'p', galleryStyleId: styleC.galleryStyleId })).images.length, 2);
    const repairC = await f.revisions().createBatch({ projectId: 'p', imageIds: c.imageIds, instruction: '修复扣子', requestId: 'f'.repeat(32) });
    await complete(f, repairC, revisedPng);
    await f.gallery.setCurrent({ projectId: 'p', imageId: repairC.imageIds[0], operationId: '0'.repeat(32) });
    await f.gallery.deleteImages({ projectId: 'p', imageId: f.imageId, scope: 'asset' });
    assert.equal((await f.gallery.getStyle({ projectId: 'p', galleryStyleId: styleB.galleryStyleId })).currentImageId, b2.imageIds[0]);
    const fromHistory = await derive(b.imageIds[0], '战损礼服', '1');
    await complete(f, fromHistory);
    const historicalTask = (await readImageRevisionQueue(f.root)).items.find((item) => item.imageId === fromHistory.imageIds[0]);
    assert.equal(historicalTask.sourceReference.imageId, b.imageIds[0]);
    assert.equal(historicalTask.sourceReference.sha256, hash(png));
    assert.equal((await f.gallery.getStyle({ projectId: 'p', galleryStyleId: styleC.galleryStyleId })).currentImageId, repairC.imageIds[0]);
    await f.gallery.deleteImages({ projectId: 'p', imageId: b.imageIds[0], scope: 'asset' });
    assert.equal((await f.gallery.getStyle({ projectId: 'p', galleryStyleId: styleC.galleryStyleId })).currentImageId, repairC.imageIds[0]);
    await f.unchanged();
    assert.deepEqual(await derive(f.imageId, '礼服', 'a'), b, 'durable replay needs neither source nor current formal contents');
  });
}

test('competing first results adopt only one target primary; subsequent roots and redraws remain candidates', async (t) => {
  const f = await prepare(t, false);
  const style = (await f.gallery.listStyles({ projectId: 'p' })).styles.find((item) => item.name === '礼服');
  const request = { projectId: 'p', imageIds: [f.imageId], instruction: '礼服主图',
    target: { kind: 'existing', galleryStyleId: style.galleryStyleId, identityInstruction } };
  const batches = await Promise.all(['1', '2'].map((id) => f.revisions().createDerivation({ ...request, requestId: id.repeat(32) })));
  assert.equal(batches[0].targets[0].groupId, batches[1].targets[0].groupId);
  // Complete both before the first gallery observation to exercise first-image arbitration.
  const withoutReconcile = { ...f, gallery: { reconcile: async () => {} } };
  await complete(withoutReconcile, batches[1], revisedPng);
  await complete(withoutReconcile, batches[0]);
  await Promise.all([f.gallery.reconcile({ projectId: 'p' }), f.gallery.reconcile({ projectId: 'p' })]);
  assert.equal((await f.gallery.getStyle({ projectId: 'p', galleryStyleId: style.galleryStyleId })).currentImageId, batches[1].imageIds[0]);
  const versions = await f.gallery.listVersions({ projectId: 'p', assetId: style.assetId });
  assert.equal(versions.versions.filter((version) => version.reviewStatus === 'current').length, 1);
  const more = await f.revisions().createDerivation({ ...request, requestId: '3'.repeat(32) });
  await complete(f, more);
  assert.equal((await f.gallery.getStyle({ projectId: 'p', galleryStyleId: style.galleryStyleId })).currentImageId, batches[1].imageIds[0]);
  await f.unchanged();
});

for (const [assetType, prefix, folder] of [['characters', 'CHAR', '角色'], ['creatures', 'CRE', '生物'],
  ['extras', 'EXTRA', '群演'], ['props', 'PROP', '道具'], ['scenes', 'SCENE', '场景']]) {
  test(`${assetType} free styles freeze category specifications and support revision without formal IDs`, async (t) => {
    const f = await fixture(t);
    const assetId = `${prefix}-010-EP1`;
    const sourcePath = `输出/资产图/${folder}/${assetId}_来源.png`;
    await put(f.root, sourcePath, png);
    const sourceId = `img-${hash(assetType)}`;
    await f.gallery.registerReceipt({ projectId: 'p', receipt: { imageId: sourceId, assetId, assetKey: `${assetType}:${assetId}`,
      assetName: '原始外观', assetType, sourcePath, backend: 'builtin', prompt: '旧设定', promptSource: 'exact', inputFingerprint: hash(assetId) } });
    const batch = await f.revisions().createDerivation({ projectId: 'p', imageIds: [sourceId], instruction: '改变表面材质',
      target: { kind: 'free', name: '新外观', description: '目标说明', identityInstruction: '保持主体身份' }, requestId: '7'.repeat(32) });
    await complete(f, batch);
    const item = (await readImageRevisionQueue(f.root)).items[0];
    assert.equal(item.targetSnapshot.assetType, assetType);
    assert.ok(item.effectivePrompt.includes(item.targetSnapshot.categorySpecification));
    const repair = await f.revisions().createBatch({ projectId: 'p', imageIds: batch.imageIds, instruction: '修改细节', mode: 'prompt_redraw', requestId: '8'.repeat(32) });
    let frozen;
    for (let attempt = 0; attempt < 100; attempt++) {
      frozen = (await readImageRevisionQueue(f.root)).items.find((value) => value.imageId === repair.imageIds[0]);
      if (frozen.preparation?.status === 'ready') break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(frozen.preparation.status, 'ready');
    await complete(f, repair, revisedPng);
    await f.gallery.setCurrent({ projectId: 'p', imageId: repair.imageIds[0], operationId: '9'.repeat(32) });
    assert.equal((await f.gallery.getStyle({ projectId: 'p', galleryStyleId: item.imageOwner.galleryStyleId })).currentImageId, repair.imageIds[0]);
  });
}
