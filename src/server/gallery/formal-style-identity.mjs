import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { lstat } from 'node:fs/promises';
import { readImportedIdentitySnapshot, readIdentityJson } from '../asset-identity-storage.mjs';
import { resolveProjectScreenplayRoot } from '../project-storage/layout.mjs';
import { screenplayStoragePaths } from '../../../engine/scripts/lib/project-storage-layout.mjs';
import { withRecoveredPipelineTransactionSnapshot } from '../../../engine/scripts/lib/pipeline-runtime/transaction-protocol.mjs';
import { validateCurrentFormalAssetsDocument } from '../../../engine/scripts/lib/formal-assets-contract.mjs';
import { normalizeStyle } from './style-contracts.mjs';
import { fail } from './errors.mjs';
import { readModernFormalIdentity } from './modern-formal-identity.mjs';
import { IdentitySealStore } from '../screenplay-pipeline/identity-seal-store.mjs';

const stableId = (prefix, ...parts) => `${prefix}-${createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32)}`;
const label = (name, subject) => {
  for (const [open, close] of [['（', '）'], ['(', ')']]) {
    if (name.startsWith(`${subject}${open}`) && name.endsWith(close)) return name.slice(subject.length + 1, -1).trim() || name;
  }
  return name.startsWith(`${subject}·`) ? name.slice(subject.length + 1) : name;
};
const invalid = () => fail('GALLERY_IDENTITY_INVALID', '已确认身份与当前正式资产不一致', { status: 409 });
const text = (value) => typeof value === 'string' && value.trim() && value.length <= 1024 && !value.includes('\0');

export const readFormalStyleIdentity = async (context, stored, { afterRead = async () => {} } = {}) => {
  const cacheRoot = await resolveProjectScreenplayRoot(context.projectRoot);
  try { await lstat(cacheRoot); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  const sealStore = new IdentitySealStore(context.projectRoot);
  return sealStore.withReadSnapshot(({ readCurrent: readSeal }) => withRecoveredPipelineTransactionSnapshot(cacheRoot, async () => {
    const storage = screenplayStoragePaths(cacheRoot);
    const importedSnapshot = await readImportedIdentitySnapshot({
      projectRoot: context.projectRoot, projectId: context.id, cacheRoot, storage, afterRead
    });
    const imported = importedSnapshot?.value;
    if (imported) {
      const rows = imported.rows.filter((row) => row.status === 'confirmed');
      const active = new Set(rows.map((row) => row.galleryStyleId));
      return { imported: true, currentIds: new Set(imported.rows.map((row) => row.assetId)),
        styles: imported.styles.filter((style) => active.has(style.galleryStyleId)).map((style) => ({ ...style,
          description: importedSnapshot.formalAssets.find((asset) => asset.assetId === rows.find((row) => row.galleryStyleId === style.galleryStyleId)?.assetId)?.productionNotes ?? '' })),
        bindings: new Map(rows.map((row) => [row.galleryStyleId, { assetId: row.assetId, assetType: row.assetType }])),
        entities: new Map(imported.entities.map((entity) => [entity.entityId, {
          entityId: entity.entityId, name: entity.subjectName, defaultStyleId: entity.defaultStyleId,
          defaultReason: entity.defaultReason ?? '来源尚未确认基础形态'
        }])) };
    }
    const external = await readIdentityJson(context.projectRoot, storage.externalAssetRegistration);
    await afterRead('external-registration');
    // External publication supersedes abandoned internal analysis, including
    // an unfinished seal.
    if (external.exists) return null;
    const modern = await readModernFormalIdentity(context, cacheRoot, { afterRead, readSeal });
    const formal = (await readIdentityJson(context.projectRoot, storage.formalAssets)).value;
    await afterRead('formal-assets');
    if (!formal) return null;
    validateCurrentFormalAssetsDocument(formal);
    const series = (await readIdentityJson(context.projectRoot, join(cacheRoot, 'series-usage.json'))).value;
    await afterRead('series-usage');
    let usage = modern ?? series;
    if (!usage) {
      usage = (await readIdentityJson(context.projectRoot, join(cacheRoot, 'asset-identity-usage.json'))).value;
      await afterRead('legacy-usage');
    }
    if (!usage) return null;
    if (usage.version !== 1 || !Array.isArray(usage.assets)) invalid();
    const current = new Map(formal.assets.map((asset) => [asset.assetId, asset]));
    const styles = new Map();
    const bindings = new Map();
    const entities = new Map();
    const defaults = new Map();
    for (const row of usage.assets) {
      const asset = current.get(row.assetId);
      if (!asset) continue;
      if (row.category !== asset.category || !text(row.internalEntityId) || !text(row.internalAssetId)
        || !text(row.entityName) || !text(row.assetName) || typeof row.isDefault !== 'boolean'
        || !['new', 'reuse', 'pending'].includes(row.decision)) invalid();
      const entityId = row.historicalEntityId || stableId('entity', context.id, row.internalEntityId);
      const adopted = row.creationSource && stored.find((style) =>
        style.creationSource.projectId === row.creationSource.projectId
        && style.creationSource.galleryStyleId === row.creationSource.galleryStyleId);
      const galleryStyleId = adopted?.galleryStyleId ?? stableId('style', context.id, row.visualId || row.internalAssetId, entityId);
      const entity = entities.get(entityId) ?? { entityId, name: row.entityName.trim(),
        defaultStyleId: null, defaultReason: '来源尚未确认基础形态' };
      if (row.decision === 'pending' && row.reason) entity.defaultReason = row.reason;
      entities.set(entityId, entity);
      const candidates = defaults.get(entityId) ?? new Map();
      if (row.isDefault && row.decision !== 'pending') candidates.set(galleryStyleId, row.reason || '沿用提取归并结果');
      defaults.set(entityId, candidates);
      const existing = stored.find((style) => style.galleryStyleId === galleryStyleId);
      const style = normalizeStyle({ galleryStyleId, entityId, assetType: asset.category,
        name: label(asset.assetName, entity.name), description: asset.productionNotes ?? '',
        creationSource: row.creationSource ?? existing?.creationSource ?? { projectId: context.id,
          seasonNumber: usage.settings?.seasonNumber ?? null, galleryStyleId },
        firstFormalBinding: row.firstFormalBinding ?? existing?.firstFormalBinding ?? { projectId: context.id,
          seasonNumber: usage.settings?.seasonNumber ?? null, assetType: asset.category, assetId: asset.assetId },
        createdAt: existing?.createdAt ?? new Date(0).toISOString(),
        sourceReference: existing?.sourceReference ?? null,
        legacyAssetKey: `${asset.category}:${asset.assetId}` });
      if (bindings.has(galleryStyleId) && bindings.get(galleryStyleId).assetId !== asset.assetId) invalid();
      styles.set(galleryStyleId, style);
      bindings.set(galleryStyleId, { assetId: asset.assetId, assetType: asset.category, assetName: asset.assetName });
    }
    for (const [entityId, entity] of entities) {
      const candidates = defaults.get(entityId);
      if (candidates.size === 1) [entity.defaultStyleId, entity.defaultReason] = [...candidates][0];
      else if (candidates.size > 1) entity.defaultReason = '来源标记了多个基础形态';
    }
    return { imported: false, styles: [...styles.values()], bindings, entities, currentIds: new Set(current.keys()) };
  }));
};
