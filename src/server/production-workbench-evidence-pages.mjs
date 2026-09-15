import { productionDigest, productionError } from './production-workbench-storage.mjs';
import { readProductionWorkbenchPageCacheEvidence, writeProductionWorkbenchPageCacheEvidence } from './production-workbench-page-cache.mjs';

export const productionEvidenceKinds = new Set(['identity', 'relationships', 'occurrences', 'visual', 'setting', 'importance']);
export const productionEvidenceGroupKey = (kind, discriminator = kind) =>
  `${kind}-${productionDigest([kind, discriminator]).slice(0, 20)}`;

const group = (kind, discriminator, label, description, evidence = []) => ({
  key: productionEvidenceGroupKey(kind, discriminator), label, description: description ?? '', evidence
});

const groupsFor = (asset, kind) => {
  if (kind === 'identity') return [
    ...(asset.identityFacts ?? []).map((fact, index) => group(kind, ['fact', index, fact.statement],
      `身份：${fact.statement}`, fact.qualification, fact.evidence)),
    ...(asset.aliases ?? []).map((alias, index) => group(kind, ['alias', index, alias.name],
      `原文称呼：${alias.name}`, '', alias.evidence))
  ];
  if (kind === 'relationships') return (asset.relationships ?? []).map((relation, index) =>
    group(kind, [index, relation.targetEntityId, relation.targetName, relation.relation],
      `与${relation.targetName}的关系：是对方的${relation.relation}`, relation.qualification, relation.evidence));
  if (kind === 'occurrences') return [group(kind, kind, '逐次出场事实', '', asset.occurrences)];
  if (kind === 'visual') return [group(kind, kind, '造型原文依据', '', asset.scriptEvidence)];
  if (kind === 'setting') return [group(kind, kind, '剧本设定原文', '', asset.scriptSettingEvidence)];
  return [group(kind, kind, '重要性依据', '', asset.importanceEvidence)];
};

const datasetFor = (data, asset, kind) => {
  const groups = groupsFor(asset, kind);
  const items = groups.flatMap(section => (section.evidence ?? []).map((quote, index) => ({
    locationKey: `${section.key}-${productionDigest([quote.sourceFingerprint ?? null, quote.episodeIndex ?? null,
      quote.sceneIndex ?? null, quote.sourceSpan ?? null, quote.text, index]).slice(0, 24)}`,
    groupKey: section.key, episodeIndex: quote.episodeIndex ?? null, sceneIndex: quote.sceneIndex ?? null,
    location: quote.location ?? '', sourceSpan: quote.sourceSpan ? structuredClone(quote.sourceSpan) : null,
    text: quote.text
  })));
  const sourceVersion = productionDigest([data.projectId, data.revision, asset.key, kind,
    groups.map(section => [section.key, section.label, section.description]), items]);
  return { version: 1, schemaVersion: 1, projectId: data.projectId, assetKey: asset.key,
    assetName: asset.assetName, kind, sourceVersion,
    groups: groups.map(section => ({ key: section.key, label: section.label,
      description: section.description, count: section.evidence?.length ?? 0 })), items };
};

export async function writeProductionWorkbenchEvidenceDataset(root, data, key, kind) {
  if (!productionEvidenceKinds.has(kind)) throw productionError('PRODUCTION_EVIDENCE_KIND_INVALID', '证据类型无效', 400);
  const asset = data.assets.find(item => item.key === key);
  if (!asset) return null;
  const dataset = datasetFor(data, asset, kind);
  return writeProductionWorkbenchPageCacheEvidence({ projectRoot: root, projectId: data.projectId }, key, kind, dataset);
}

const readDataset = async (project, key, kind) => {
  const dataset = await readProductionWorkbenchPageCacheEvidence(project, key, kind);
  if (!dataset) return null;
  if (dataset.version !== 1 || dataset.schemaVersion !== 1 || dataset.projectId !== project.projectId
    || dataset.assetKey !== key || dataset.kind !== kind || !Array.isArray(dataset.groups)
    || !Array.isArray(dataset.items)) return null;
  return dataset;
};

const decodeCursor = (cursor) => {
  if (!cursor) return null;
  try {
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (value?.version !== 1 || typeof value.sourceVersion !== 'string'
      || !Number.isSafeInteger(value.offset) || value.offset < 0) throw new Error('invalid');
    return value;
  } catch {
    throw productionError('PRODUCTION_EVIDENCE_CURSOR_INVALID', '证据分页位置无效，请重新打开证据。', 400);
  }
};

const encodeCursor = (sourceVersion, offset) => Buffer.from(JSON.stringify({ version: 1, sourceVersion, offset }), 'utf8').toString('base64url');

export async function readProductionWorkbenchEvidencePage(project, { key, kind, cursor = null, limit = 50 }) {
  if (typeof key !== 'string' || !key || key.length > 1000) return null;
  if (!productionEvidenceKinds.has(kind)) throw productionError('PRODUCTION_EVIDENCE_KIND_INVALID', '证据类型无效', 400);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw productionError('PRODUCTION_EVIDENCE_LIMIT_INVALID', '每页证据数量必须在 1 到 100 之间。', 400);
  }
  const position = decodeCursor(cursor);
  const dataset = await readDataset(project, key, kind);
  if (!dataset) {
    if (position) throw productionError('PRODUCTION_EVIDENCE_CURSOR_STALE', '证据来源已变化，请重新打开证据。', 409);
    return null;
  }
  if (position && position.sourceVersion !== dataset.sourceVersion) {
    throw productionError('PRODUCTION_EVIDENCE_CURSOR_STALE', '证据来源已变化，请重新打开证据。', 409);
  }
  const offset = position?.offset ?? 0;
  if (offset > dataset.items.length) throw productionError('PRODUCTION_EVIDENCE_CURSOR_INVALID', '证据分页位置无效，请重新打开证据。', 400);
  const items = dataset.items.slice(offset, offset + limit);
  const nextOffset = offset + items.length;
  return { schemaVersion: 1, projectId: dataset.projectId, assetKey: dataset.assetKey,
    assetName: dataset.assetName, kind: dataset.kind, sourceVersion: dataset.sourceVersion,
    total: dataset.items.length, groups: structuredClone(dataset.groups), items: structuredClone(items),
    nextCursor: nextOffset < dataset.items.length ? encodeCursor(dataset.sourceVersion, nextOffset) : null };
}
