import fs from 'node:fs/promises';
import path from 'node:path';
import { assertSafeOutputPath, readStableFileSnapshot, readValidatedPngInfo } from './pipeline_runtime.mjs';
import { validFormalReference } from './formal-production-reference.mjs';

// Conversion retires execution history. Existing production is represented by
// verified gallery selection, never by a fabricated successful queue attempt.
export async function readSeasonAdoptedImages(root, { validateReferences = true } = {}) {
  const snapshots = [];
  const read = async (relative) => {
    const target = path.join(root, relative); await assertSafeOutputPath(root, target);
    const snapshot = await readStableFileSnapshot(target); snapshots.push({ target, ...snapshot });
    if (!snapshot.exists) return null;
    if (snapshot.size > 128 * 1024 * 1024) throw new Error('图库采用资料过大');
    return JSON.parse(await fs.readFile(target, 'utf8'));
  };
  const migration = await read('.ka/state/series/migration.json');
  const usage = await read('cache/screenplay/series-usage.json');
  const derivations = new Set((usage?.settings?.enabled ? usage.assets : [])?.filter((asset) =>
    asset.decision !== 'reuse' && asset.referenceVisualId).map((asset) => asset.assetId) ?? []);
  const images = new Map();
  const production = await read('.ka/state/series/production.json');
  const formal = new Map(Object.entries(production?.assets ?? {}));
  for (const asset of usage?.settings?.enabled ? usage.assets ?? [] : []) {
    if (!formal.has(asset.assetId) && (asset.decision === 'reuse' || asset.referenceVisualId)) {
      formal.set(asset.assetId, { ...asset, status: 'waiting_source' });
    }
  }
  for (const state of formal.values()) {
    if (!validateReferences || !state.formalReference) continue;
    if (!validFormalReference(state.formalReference)) throw new Error('正式造型参考快照无效，请重新准备生产');
    const target = path.join(root, state.formalReference.path);
    await assertSafeOutputPath(root, target);
    const snapshot = await readValidatedPngInfo(target);
    if (!snapshot || snapshot.sha256 !== state.formalReference.sha256 || snapshot.size !== state.formalReference.size) {
      throw new Error('正式造型参考图片已损坏，请重新准备生产');
    }
    snapshots.push({ target, ...await readStableFileSnapshot(target) });
  }
  if (migration && !migration.complete) throw new Error('项目转换尚未完成，请先恢复转换');
  if (migration?.version === 2 && migration.complete) {
    const current = await read('.ka/state/gallery/current.json');
    const aliases = await read('.ka/state/gallery/asset-aliases.json');
    const catalog = await read('.ka/state/gallery/styles.json');
    const imported = await read('cache/screenplay/导入身份.json');
    const bindings = new Map([...(catalog?.styles ?? []), ...(imported?.styles ?? [])]
      .filter((style) => style.firstFormalBinding?.projectId === migration.plan.projectId)
      .map((style) => [style.galleryStyleId, style.firstFormalBinding.assetId]));
    const trash = await read('.ka/state/gallery/trash-state.v1.json');
    const unavailable = new Set((trash?.entries ?? []).flatMap((entry) => entry.imageIds));
    for (const image of migration.plan.images) if (image.role === 'reference') unavailable.add(image.imageId);
    for (const [assetKey, imageId] of Object.entries(current?.currentByAsset ?? {})) {
      if (!/^img-[a-f0-9]{64}$/u.test(imageId) || unavailable.has(imageId)) continue;
      const receipt = await read(`.ka/state/gallery/receipts/${imageId}.json`);
      if (!receipt || receipt.imageId !== imageId || (receipt.outputPurpose ?? 'primary') !== 'primary') continue;
      const id = aliases?.assets?.[receipt.assetId] ?? receipt.assetId;
      if (assetKey !== `${receipt.assetType}:${id}` || !/^[a-f0-9]{64}$/u.test(receipt.source?.sha256 ?? '')) continue;
      const target = path.join(root, `.ka/state/gallery/blobs/${receipt.source.sha256.slice(0, 2)}/${receipt.source.sha256}.png`);
      await assertSafeOutputPath(root, target);
      try {
        const snapshot = await readValidatedPngInfo(target);
        if (snapshot.sha256 !== receipt.source.sha256 || snapshot.size !== receipt.source.size) continue;
        snapshots.push({ target, ...await readStableFileSnapshot(target) });
        images.set(bindings.get(receipt.imageOwner?.galleryStyleId) ?? id, imageId);
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }
  return { images, derivations, formal, assertUnchanged: async () => {
    for (const before of snapshots) {
      const after = await readStableFileSnapshot(before.target);
      if (before.exists !== after.exists || before.sha256 !== after.sha256) throw new Error('图库采用状态在准备队列期间变化，请重试');
    }
  } };
}
