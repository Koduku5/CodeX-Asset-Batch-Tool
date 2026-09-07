import { basename } from 'node:path';
import { createHash } from 'node:crypto';
import { formalIdentityHash, reviseIdentity } from './asset-identity-ledger.mjs';

// Only these declared current identity slots are writable. Evidence, original
// spreadsheet rows, requests, receipts and revision history are never traversed.
export function migrationProjector(plan, settings, receipts = []) {
  const ids = new Map(plan.assets.map((asset) => [asset.from, asset.to]));
  const paths = new Map(plan.images.map((image) => [image.from, image.to]));
  const keys = new Map(); const groups = new Map();
  const hash = (value) => createHash('sha256').update(value).digest('hex');
  for (const asset of plan.assets) {
    for (const type of [asset.category, { characters: '角色', creatures: '生物', extras: '群演', scenes: '场景', props: '道具' }[asset.category]]) {
      keys.set(`${type}:${asset.from}`, `${type}:${asset.to}`);
    }
  }
  for (const receipt of receipts) {
    if (receipt.imageOwner || !keys.has(receipt.assetKey)) continue;
    const purpose = receipt.derivation?.outputPurpose ?? receipt.outputPurpose ?? 'primary';
    const seed = (key) => purpose === 'primary' ? `primary\0${key}` : `derived\0${key}\0${purpose}`;
    groups.set(`grp-${hash(seed(receipt.assetKey))}`, `grp-${hash(seed(keys.get(receipt.assetKey)))}`);
  }
  const fields = (record, names, mapping = ids) => {
    if (!record || typeof record !== 'object') return;
    for (const name of names) if (mapping.has(record[name])) record[name] = mapping.get(record[name]);
  };
  const rows = (values, names = ['assetId']) => { for (const row of values ?? []) fields(row, names); };
  const mapIndex = (value, mapping, transform = (item) => item) => value && Object.fromEntries(
    Object.entries(value).map(([key, item]) => [mapping.get(key) ?? key, transform(item)]));
  const current = (value) => {
    if (value.currentByAsset) value.currentByAsset = mapIndex(value.currentByAsset, keys);
    for (const name of ['currentByGroup', 'previousCurrentByGroup', 'outputByGroup', 'outputIdentityByGroup',
      'outputOwnershipByGroup', 'unownedOutputByGroup', 'missingOutputByGroup', 'legacyUnsyncedOutputByGroup']) {
      if (value[name]) value[name] = mapIndex(value[name], groups, name === 'outputByGroup' ? (item) => paths.get(item) ?? item : undefined);
    }
  };
  const style = (value) => {
    if (value.creationSource?.projectId === plan.projectId && value.creationSource.seasonNumber == null) value.creationSource.seasonNumber = settings.seasonNumber;
    if (value.firstFormalBinding?.projectId === plan.projectId) {
      fields(value.firstFormalBinding, ['assetId']); value.firstFormalBinding.seasonNumber = settings.seasonNumber;
    }
    fields(value, ['legacyAssetKey'], keys);
  };
  return (path, source, formal) => {
    let value = structuredClone(source);
    const name = basename(path);
    if (name === '正式资产.json') rows(value.assets);
    else if (name === '导入身份.json') {
      rows(value.rows); rows(value.bindings); value.styles.forEach(style);
      value.formalIdentitySha256 = formalIdentityHash(formal); value = reviseIdentity(value);
    } else if (name === '外部资产注册.json') {
      Object.values(value.assets ?? {}).forEach((items) => rows(items)); rows(value.identityRows);
    } else if (['series-usage.json', 'asset-identity-usage.json'].includes(name)) {
      rows(value.assets, ['assetId', 'sourceAssetId']); value.assets.forEach(style);
      if (name === 'series-usage.json') value.settings = settings;
    } else if (path.endsWith('gallery/styles.json')) value.styles.forEach(style);
    else if (path.endsWith('gallery/current.json')) current(value);
    else if (name === 'binding-state.v1.json') {
      rows(value.bindings, ['targetAssetId']); rows(value.bindings, []);
      for (const binding of value.bindings) fields(binding, ['targetAssetKey'], keys);
    } else if (name === 'trash-state.v1.json') {
      for (const entry of value.entries) {
        fields(entry, ['assetId']); fields(entry, ['assetKey'], keys); current(entry);
        for (const version of entry.versions ?? []) { fields(version, ['assetKey'], keys); fields(version, ['groupId'], groups); }
      }
    } else if (name === '资产编号沿革.json') {
      if (value.bindings) value.bindings = mapIndex(value.bindings, new Map(), (item) => ids.get(item) ?? item);
    } else if (name === '出场事实.json') rows(value.facts ?? value.occurrences ?? value.assets);
    else if (path.endsWith('narrative/current.json')) rows(value.publishedAssets);
    else if (path.includes('/累计记录/')) rows(Array.isArray(value) ? value : value.records);
    else if (path.includes('/单集正式结果/')) {
      if (Array.isArray(value.assets)) rows(value.assets);
      else Object.values(value.assets ?? {}).forEach((items) => rows(items));
    } else if (path.includes('/视觉规格/')) {
      fields(value, ['assetId']); rows(value.assets);
    }
    return value;
  };
}

export function migrationUsage(plan, settings, formal, previous, imported) {
  const old = new Map((previous?.assets ?? []).map((asset) => [asset.assetId, asset]));
  const importedRows = new Map((imported?.rows ?? []).map((row) => [row.assetId, row]));
  const entities = new Map((imported?.entities ?? []).map((entity) => [entity.entityId, entity]));
  return { version: 1, settings, sourceFingerprint: plan.planHash, bootstrap: true,
    defaultsReviewed: true, pending: [], assets: plan.assets.map((identity) => {
      const asset = formal.assets.find((item) => item.assetId === identity.to);
      const prior = old.get(identity.from); const row = importedRows.get(identity.from);
      return { ...prior, assetId: identity.to, sourceAssetId: identity.to,
        internalAssetId: prior?.internalAssetId ?? identity.styleId,
        internalEntityId: prior?.internalEntityId ?? identity.entityId,
        entityName: identity.subject, assetName: asset.assetName, category: asset.category,
        productionNotes: asset.productionNotes, scriptSetting: asset.scriptSetting,
        decision: 'new', historicalEntityId: '', visualId: '', referenceVisualId: '',
        isDefault: prior?.isDefault ?? Boolean(row && entities.get(row.entityId)?.defaultStyleId === row.galleryStyleId) };
    }) };
}
