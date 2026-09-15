import { productionDigest } from './production-workbench-storage.mjs';
import { productionEvidenceGroupKey } from './production-workbench-evidence-pages.mjs';
import { readProductionWorkbenchPageCacheWorkspace } from './production-workbench-page-cache.mjs';

const evidenceCount = value => Array.isArray(value) ? value.length : 0;

export const projectProductionWorkbenchWorkspace = (data, asset) => ({
  key: asset.key, assetId: asset.assetId ?? null, draftAssetId: asset.draftAssetId ?? null,
  assetName: asset.assetName, entityId: asset.entityId, entityName: asset.entityName,
  category: asset.category, sourceOrder: asset.sourceOrder, isReuse: asset.isReuse,
  roleIdentity: asset.roleIdentity ?? '', scriptSetting: asset.scriptSetting ?? '',
  visualDescription: asset.visualDescription ?? asset.scriptSetting ?? '',
  productionNotes: asset.productionNotes ?? '', identity: asset.identity ?? null,
  referenceVisualId: asset.referenceVisualId ?? null,
  referenceVisualVersion: asset.referenceVisualVersion ?? null,
  referenceUnresolved: asset.referenceUnresolved === true,
  aliases: (asset.aliases ?? []).map((alias, index) => ({ name: alias.name, evidenceCount: evidenceCount(alias.evidence),
    evidenceGroupKey: productionEvidenceGroupKey('identity', ['alias', index, alias.name]) })),
  identityFacts: (asset.identityFacts ?? []).map((fact, index) => ({ statement: fact.statement,
    qualification: fact.qualification, evidenceCount: evidenceCount(fact.evidence),
    evidenceGroupKey: productionEvidenceGroupKey('identity', ['fact', index, fact.statement]) })),
  relationships: (asset.relationships ?? []).map((relation, index) => ({ targetName: relation.targetName,
    targetEntityId: relation.targetEntityId ?? null, relation: relation.relation,
    qualification: relation.qualification, evidenceCount: evidenceCount(relation.evidence),
    evidenceGroupKey: productionEvidenceGroupKey('relationships', [index, relation.targetEntityId,
      relation.targetName, relation.relation]) })),
  occurrenceCount: evidenceCount(asset.occurrences), importance: structuredClone(asset.importance),
  evidenceCounts: { occurrences: evidenceCount(asset.occurrences),
    scriptSetting: evidenceCount(asset.scriptSettingEvidence), script: evidenceCount(asset.scriptEvidence),
    identity: [...(asset.identityFacts ?? []), ...(asset.aliases ?? [])]
      .reduce((sum, fact) => sum + evidenceCount(fact.evidence), 0),
    relationships: (asset.relationships ?? []).reduce((sum, relation) => sum + evidenceCount(relation.evidence), 0),
    importance: evidenceCount(asset.importanceEvidence) },
  evidenceUnavailableReason: asset.evidenceUnavailableReason ?? null,
  review: { canEdit: data.review?.canEdit === true },
  production: data.production ? { revision: data.production.revision,
    status: structuredClone(data.production.assetsByKey[asset.key] ?? null) } : null
});

export async function readProductionWorkbenchWorkspace(project, key) {
  if (typeof key !== 'string' || !key || key.length > 1000) return null;
  const cached = await readProductionWorkbenchPageCacheWorkspace(project, key);
  if (cached) {
    const workspace = structuredClone(cached.workspace);
    if (workspace.production) workspace.production.revision = cached.productionRevision;
    return { schemaVersion: 1, projectId: project.projectId,
      revision: cached.cacheRevision, workspace };
  }
  return null;
}

export const productionWorkbenchWorkspaceCacheEntries = (data, state = null) => {
  return Object.fromEntries(data.assets.map(asset => {
    const workspace = projectProductionWorkbenchWorkspace(data, asset);
    if (workspace.production) delete workspace.production.revision;
    return [asset.key, { schemaVersion: 1, projectId: data.projectId,
      cacheRevision: productionDigest(workspace), workspace }];
  }));
};
