import { createHash, randomUUID } from 'node:crypto';
import { normalizeStyle } from './gallery/style-contracts.mjs';
import { SHEET_TO_TYPE } from './gallery/constants.mjs';
import { applyImportedDefaults } from './asset-identity-defaults.mjs';

export const identityError = (code, message, status = 409) => Object.assign(new Error(message), { code, status });
export const identityHash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const id = (prefix) => `${prefix}-${randomUUID().replaceAll('-', '')}`;
const key = (...parts) => JSON.stringify(parts);
// Production notes and importance can change independently of identity.
export const formalIdentityHash = (formal) => identityHash(formal.assets.map(({ category, assetId, assetName }) => ({ category, assetId, assetName })));
export const reviseIdentity = (document) => {
  const { revision: _revision, ...content } = document;
  return { ...content, revision: identityHash(content) };
};

export const buildImportedIdentity = ({ projectId, registration, formal, previous = null }) => {
  const entities = structuredClone(previous?.entities ?? []);
  const styles = structuredClone(previous?.styles ?? []);
  const bindings = structuredClone(previous?.bindings ?? []);
  const previousRows = new Map((previous?.rows ?? []).map((row) => [row.assetId, row]));
  for (const binding of bindings) {
    if (!binding.subjectSourceId && previousRows.get(binding.assetId)?.status === 'confirmed') {
      binding.subjectSourceId = previousRows.get(binding.assetId).subjectSourceId ?? null;
    }
  }
  const oldBindings = new Map(bindings.map((binding) => [binding.assetId, binding]));
  const notesById = new Map(Object.values(registration.assets).flat().map((asset) => [asset.assetId, asset.productionNotes]));
  const imported = new Map((registration.identityRows ?? []).map((row) => [row.assetId, row]));
  const rows = Object.entries(registration.assets).flatMap(([category, assets]) => assets.map((asset) => {
    const evidence = imported.get(asset.assetId);
    if (evidence && (evidence.category !== category || evidence.rowNumber !== asset.rowNumber)) {
      throw identityError('ASSET_IDENTITY_INVALID', '身份原行与正式资产不一致', 422);
    }
    return { ...(evidence ?? { category, assetId: asset.assetId, sheetName: category,
      rowNumber: asset.rowNumber, subjectName: null, formName: null, originalHeaders: [],
      originalRow: [], originalFormulas: [], reasons: ['旧表缺少明确主体与造型列'] }),
      assetName: asset.assetName, assetType: SHEET_TO_TYPE[category], entityId: null, galleryStyleId: null,
      reasons: [...(evidence?.reasons ?? ['旧表缺少明确主体与造型列'])], status: 'needs_review' };
  }));
  const counts = new Map();
  const sourceIds = new Map();
  for (const row of rows) {
    const match = key(row.assetType, row.subjectName, row.formName);
    counts.set(match, (counts.get(match) ?? 0) + 1);
    if (row.subjectSourceId) {
      const entityKey = key(row.assetType, row.subjectName);
      const ids = sourceIds.get(entityKey) ?? new Set(); ids.add(row.subjectSourceId); sourceIds.set(entityKey, ids);
    }
  }
  const entitiesByKey = new Map(entities.map((entity) => [key(entity.assetType, entity.subjectName), entity]));
  const stylesByKey = new Map(styles.map((style) => [key(style.entityId, style.name), style]));
  for (const row of rows) {
    if (!row.subjectName || !row.formName) {
      if (!row.reasons.length) row.reasons.push('缺少明确主体与造型');
      continue;
    }
    if (counts.get(key(row.assetType, row.subjectName, row.formName)) > 1) row.reasons.push('同一主体与造型对应多个公开资产，身份待确认');
    if (sourceIds.get(key(row.assetType, row.subjectName))?.size > 1) row.reasons.push('同名主体对应不同的来源身份，需确认');
    const old = oldBindings.get(row.assetId);
    if (old?.subjectSourceId && row.subjectSourceId && old.subjectSourceId !== row.subjectSourceId) {
      row.reasons.push('公开资产原有来源身份与本次主体标识矛盾');
    }
    if (old?.entityId && (old.subjectName !== row.subjectName || old.formName !== row.formName || old.assetType !== row.assetType)) {
      row.reasons.push('公开资产原有身份与本次明确列矛盾');
    }
    if (row.reasons.length) continue;
    const entityKey = key(row.assetType, row.subjectName);
    let entity = entitiesByKey.get(entityKey);
    if (!entity) {
      entity = { entityId: id('entity'), assetType: row.assetType, subjectName: row.subjectName, defaultStyleId: null };
      entities.push(entity); entitiesByKey.set(entityKey, entity);
    }
    const styleKey = key(entity.entityId, row.formName);
    let style = stylesByKey.get(styleKey);
    if (!style) {
      const galleryStyleId = id('style');
      style = normalizeStyle({ galleryStyleId, entityId: entity.entityId, assetType: row.assetType,
        name: row.formName, description: notesById.get(row.assetId),
        creationSource: { projectId, seasonNumber: null, galleryStyleId },
        firstFormalBinding: { projectId, seasonNumber: null, assetType: row.assetType, assetId: row.assetId },
        createdAt: registration.registeredAt });
      styles.push(style); stylesByKey.set(styleKey, style);
    }
    style.description = notesById.get(row.assetId);
    Object.assign(row, { entityId: entity.entityId, galleryStyleId: style.galleryStyleId, status: 'confirmed' });
    if (old && !old.subjectSourceId) old.subjectSourceId = row.subjectSourceId;
    if (!old) bindings.push({ assetId: row.assetId, assetType: row.assetType, subjectName: row.subjectName, subjectSourceId: row.subjectSourceId,
      formName: row.formName, entityId: row.entityId, galleryStyleId: row.galleryStyleId });
  }
  applyImportedDefaults(entities, rows);
  return reviseIdentity({ version: 1, kind: 'external-asset-identity', projectId,
    source: { filename: registration.filename, sha256: registration.sha256, registeredAt: registration.registeredAt },
    formalIdentitySha256: formalIdentityHash(formal), entities, styles, bindings, rows });
};

export const validateIdentityLedger = (document, { projectId, formal, registration }) => {
  const invalid = () => { throw identityError('ASSET_IDENTITY_INVALID', '身份资料与当前正式资产或来源不一致'); };
  if (document?.version !== 1 || document.kind !== 'external-asset-identity' || document.projectId !== projectId
    || !Array.isArray(document.entities) || !Array.isArray(document.styles) || !Array.isArray(document.rows) || !Array.isArray(document.bindings)
    || !formal || !registration || document.source?.sha256 !== registration.sha256
    || document.source?.filename !== registration.filename || document.source?.registeredAt !== registration.registeredAt
    || document.formalIdentitySha256 !== formalIdentityHash(formal) || reviseIdentity(document).revision !== document.revision) invalid();
  const entities = new Map(document.entities.map((entity) => [entity.entityId, entity]));
  const styles = new Map(document.styles.map((style) => [style.galleryStyleId, normalizeStyle(style)]));
  if (entities.size !== document.entities.length || styles.size !== document.styles.length) invalid();
  const formalRows = new Map(formal.assets.map((asset) => [asset.assetId, asset]));
  if (document.rows.length !== formalRows.size || new Set(document.rows.map((row) => row.assetId)).size !== formalRows.size) invalid();
  for (const entity of entities.values()) {
    if (!/^entity-[a-f0-9]{32}$/u.test(entity.entityId) || !entity.subjectName
      || entity.defaultStyleId !== null && styles.get(entity.defaultStyleId)?.entityId !== entity.entityId) invalid();
  }
  for (const style of styles.values()) if (entities.get(style.entityId)?.assetType !== style.assetType) invalid();
  const bindings = new Map(document.bindings.map((binding) => [binding.assetId, binding]));
  if (bindings.size !== document.bindings.length) invalid();
  for (const binding of bindings.values()) {
    if (styles.get(binding.galleryStyleId)?.entityId !== binding.entityId
      || styles.get(binding.galleryStyleId)?.name !== binding.formName
      || entities.get(binding.entityId)?.subjectName !== binding.subjectName
      || entities.get(binding.entityId)?.assetType !== binding.assetType) invalid();
  }
  const boundStyles = new Set();
  for (const row of document.rows) {
    const asset = formalRows.get(row.assetId);
    if (!asset || row.assetName !== asset.assetName || row.assetType !== asset.category
      || SHEET_TO_TYPE[row.category] !== row.assetType || !Array.isArray(row.reasons)
      || !Array.isArray(row.originalRow) || !Array.isArray(row.originalHeaders)
      || !Array.isArray(row.originalFormulas) || !Number.isSafeInteger(row.rowNumber) || row.rowNumber < 2) invalid();
    if (row.status === 'confirmed') {
      const style = styles.get(row.galleryStyleId);
      if (!style || style.entityId !== row.entityId || style.assetType !== row.assetType
        || style.name !== row.formName || entities.get(row.entityId)?.subjectName !== row.subjectName
        || row.reasons.length || boundStyles.has(row.galleryStyleId)
        || bindings.get(row.assetId)?.galleryStyleId !== row.galleryStyleId) invalid();
      boundStyles.add(row.galleryStyleId);
    } else if (row.status !== 'needs_review' || row.entityId !== null || row.galleryStyleId !== null || !row.reasons.length) invalid();
  }
  return document;
};

export const identityView = (document) => {
  const rowsByEntity = new Map();
  for (const row of document?.rows ?? []) {
    const group = rowsByEntity.get(row.entityId) ?? [];
    group.push(row); rowsByEntity.set(row.entityId, group);
  }
  return { revision: document?.revision ?? null, source: document?.source ?? null,
  groups: (document?.entities ?? []).flatMap((entity) => {
    const rows = rowsByEntity.get(entity.entityId) ?? [];
    return rows.length ? [{ ...entity, styles: rows.map((row) => ({ galleryStyleId: row.galleryStyleId,
      name: row.formName, assetId: row.assetId })) }] : [];
  }), pending: (document?.rows ?? []).filter((row) => row.status === 'needs_review') };
};
