import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { readWorkbookIdentity, assertWorkbookIdentityUnchanged } from './workbook/identity-columns.mjs';
import path from 'node:path';
import { assertSafeOutputPath, readStableFileSnapshot } from './pipeline_runtime.mjs';
import { currentScreenplayStoragePaths } from './project-storage-layout.mjs';
import { readCurrentFormalAssetsFile } from './formal-assets-contract.mjs';

const hash = (value) => createHash('sha256').update(value).digest('hex').slice(0, 16);
const label = (value) => String(value).normalize('NFC').replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/gu, '_')
  .replace(/[. ]+$/u, '').slice(0, 40) || '未命名';
export const galleryIdentityFolder = ({ subject, form, entityId, styleId }) => [
  `${label(subject)}--${hash(entityId)}`, `${label(form)}--${hash(`${entityId}\0${styleId}`)}`
].join('/');

export const isGalleryIdentityFolder = (value) => typeof value === 'string' && value.length <= 117
  && /^[^<>:"/\\|?*\u0000-\u001f\u007f]+--[a-f0-9]{16}\/[^<>:"/\\|?*\u0000-\u001f\u007f]+--[a-f0-9]{16}$/u.test(value);

export const readGalleryOutputLayout = async (projectRoot, assets) => {
  const formalPath = currentScreenplayStoragePaths(path.join(projectRoot, 'cache/screenplay')).formalAssets;
  await assertSafeOutputPath(projectRoot, formalPath);
  const formalSnapshot = await readStableFileSnapshot(formalPath);
  const formal = await readCurrentFormalAssetsFile(formalPath);
  const current = new Map(formal?.document.assets.map((asset) => [asset.assetId, asset]) ?? []);
  const selected = assets.map((asset) => {
    const currentAsset = current.get(asset.assetId);
    return currentAsset && currentAsset.category === asset.category ? currentAsset : asset;
  });
  const allAssets = new Map([...current, ...selected.map((asset) => [asset.assetId, asset])]);
  const identity = await readWorkbookIdentity({ projectRoot, document: { assets: [...allAssets.values()] } });
  identity.snapshots.push({ target: formalPath, ...formalSnapshot });
  await assertWorkbookIdentityUnchanged(identity);
  const folders = new Map([...identity.outputIdentities].map(([assetId, value]) => [assetId, galleryIdentityFolder(value)]));
  const stylesPath = path.join(projectRoot, '.ka/state/gallery/styles.json');
  await assertSafeOutputPath(projectRoot, stylesPath);
  const stylesSnapshot = await readStableFileSnapshot(stylesPath);
  identity.snapshots.push({ target: stylesPath, ...stylesSnapshot });
  if (stylesSnapshot.exists) {
    const catalog = JSON.parse(await fs.readFile(stylesPath, 'utf8'));
    if (catalog.version !== 1 || !Array.isArray(catalog.styles)) throw new Error('图库造型目录无效');
    const importedSnapshot = identity.snapshots.find((item) => item.exists && item.target === currentScreenplayStoragePaths(path.join(projectRoot, 'cache/screenplay')).externalAssetIdentity);
    const imported = importedSnapshot ? JSON.parse(await fs.readFile(importedSnapshot.target, 'utf8')) : null;
    const styles = [...catalog.styles, ...(imported?.styles ?? [])];
    for (const asset of assets) {
      const style = styles.find((item) => item.galleryStyleId === asset.galleryStyleId);
      if (!style || folders.has(asset.assetId)) continue;
      const source = styles.find((item) => item.entityId === style.entityId && item.firstFormalBinding);
      const sourceIdentity = identity.outputIdentities.get(source?.firstFormalBinding?.assetId);
      folders.set(asset.assetId, galleryIdentityFolder({ subject: sourceIdentity?.subject ?? source?.name ?? style.name,
        form: style.name, entityId: sourceIdentity?.entityId ?? style.entityId, styleId: style.galleryStyleId }));
    }
  }
  return {
    folders,
    assertUnchanged: () => assertWorkbookIdentityUnchanged(identity)
  };
};
