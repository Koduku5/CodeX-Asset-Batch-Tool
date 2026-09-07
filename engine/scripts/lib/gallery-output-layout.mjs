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
  const identity = await readWorkbookIdentity({ projectRoot, document: { assets: assets.map((asset) => {
    const currentAsset = current.get(asset.assetId);
    return currentAsset && currentAsset.category === asset.category ? currentAsset : asset;
  }) } });
  identity.snapshots.push({ target: formalPath, ...formalSnapshot });
  await assertWorkbookIdentityUnchanged(identity);
  return {
    folders: new Map([...identity.outputIdentities].map(([assetId, value]) => [assetId, galleryIdentityFolder(value)])),
    assertUnchanged: () => assertWorkbookIdentityUnchanged(identity)
  };
};
