import fs from 'node:fs/promises';
import path from 'node:path';
import { assertSafeOutputPath, readStableFileSnapshot } from '../pipeline_runtime.mjs';
import { currentScreenplayStoragePaths } from '../project-storage-layout.mjs';

export const IDENTITY_HEADERS = Object.freeze(['主体', '造型', '基础形态', '主体标识', '基础形态依据']);
export const IDENTITY_COLUMN_WIDTHS = Object.freeze([24, 28, 14, 30, 48]);
const formLabel = (name, subject) => {
  for (const [open, close] of [['【', '】'], ['（', '）'], ['(', ')']]) {
    if (name.startsWith(`${subject}${open}`) && name.endsWith(close)) return name.slice(subject.length + 1, -1);
  }
  return name.startsWith(`${subject}·`) ? name.slice(subject.length + 1) : name;
};

export const readWorkbookIdentity = async ({ projectRoot, document }) => {
  const cacheRoot = path.join(projectRoot, 'cache/screenplay');
  const storage = currentScreenplayStoragePaths(cacheRoot);
  const paths = [storage.externalAssetIdentity, path.join(cacheRoot, 'series-usage.json'), path.join(cacheRoot, 'asset-identity-usage.json')];
  const snapshots = [];
  let value = null;
  let imported = false;
  for (const target of paths) {
    await assertSafeOutputPath(projectRoot, target);
    const snapshot = await readStableFileSnapshot(target);
    snapshots.push({ target, ...snapshot });
    if (!snapshot.exists) continue;
    if (snapshot.size > 128 * 1024 * 1024) throw new Error('主体与基础形态来源超过安全容量');
    value = JSON.parse(await fs.readFile(target, 'utf8'));
    if (!value || value.version !== 1) throw new Error('主体与基础形态来源无效');
    imported = target === storage.externalAssetIdentity;
    break;
  }
  const cells = new Map();
  const outputIdentities = new Map();
  if (value) {
    const rows = imported ? value.rows : value.assets;
    if (!Array.isArray(rows) || imported && (!Array.isArray(value.entities) || !Array.isArray(value.styles))) throw new Error('主体与基础形态来源结构无效');
    const current = new Map(document.assets.map((asset) => [asset.assetId, asset]));
    const entities = new Map((value.entities ?? []).map((entity) => [entity.entityId, entity]));
    for (const row of rows) {
      const asset = current.get(row.assetId);
      if (!asset) continue;
      if (cells.has(row.assetId) || (imported ? row.assetType : row.category) !== asset.category) throw new Error('主体来源与当前正式资产绑定矛盾');
      if (imported) {
        const entity = entities.get(row.entityId);
        const marker = entity?.defaultStyleId ? entity.defaultStyleId === row.galleryStyleId ? '是' : '否' : '';
        cells.set(row.assetId, [row.subjectName ?? '', row.formName ?? '', marker,
          row.subjectSourceId ?? row.entityId ?? '', entity?.defaultReason ?? '来源尚未确认基础形态']);
      } else {
        if (typeof row.entityName !== 'string' || !row.entityName.trim() || typeof row.internalEntityId !== 'string'
          || typeof row.assetName !== 'string' || typeof row.isDefault !== 'boolean') throw new Error('提取结果缺少明确主体与基础形态判断');
        cells.set(row.assetId, [row.entityName, formLabel(row.assetName, row.entityName),
          row.decision === 'pending' ? '' : row.isDefault ? '是' : '否', row.internalEntityId, row.reason ?? '沿用提取关联结果']);
      }
      const subject = cells.get(row.assetId)?.[0];
      const form = imported ? cells.get(row.assetId)?.[1] : formLabel(asset.assetName ?? row.assetName, subject);
      const entityId = imported ? row.entityId : row.historicalEntityId || row.internalEntityId;
      const styleId = imported ? row.galleryStyleId : row.visualId || row.internalAssetId;
      if (subject && form && entityId && styleId && (!imported || row.status === 'confirmed')) {
        outputIdentities.set(row.assetId, { subject, form, entityId, styleId });
      }
    }
  }
  const result = { cells, snapshots, outputIdentities };
  await assertWorkbookIdentityUnchanged(result);
  return result;
};

export const assertWorkbookIdentityUnchanged = async ({ snapshots }) => {
  for (const before of snapshots) {
    const after = await readStableFileSnapshot(before.target);
    if (before.exists !== after.exists || before.exists && before.sha256 !== after.sha256) {
      throw new Error('主体或基础形态判断在最终 Excel 生成期间变化，已停止交付');
    }
  }
};
