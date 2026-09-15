import { join } from 'node:path';
import { readIdentityJson } from './asset-identity-storage.mjs';
import { ensureSafeDirectory, assertSafePath } from './gallery/path-safety.mjs';
import { projectProductionWorkbenchIndex, readProductionWorkbenchIndex } from './production-workbench-index.mjs';
import { readProductionWorkbench } from './production-workbench-service.mjs';
import { productionDigest, productionRoot } from './production-workbench-storage.mjs';
import { projectProductionWorkbenchWorkspace } from './production-workbench-workspace.mjs';
import { writeJsonFileAtomic } from './storage/atomic-json-file.mjs';

const receiptRoot = root => join(productionRoot(root), 'review-operation-receipts');
const receiptPath = (root, operationId) => join(receiptRoot(root), `${productionDigest(operationId)}.json`);

const relevantAfterKeys = mutation => [...new Set([
  ...mutation.addedKeys,
  ...mutation.changedKeys,
  ...mutation.keyMappings.flatMap(mapping => mapping.toKeys)
])];

export async function buildProductionWorkbenchChangeSet(project, reviewResult, { workspaceRoot } = {}) {
  const mutation = reviewResult?.workbenchMutation;
  if (!mutation || mutation.schemaVersion !== 1) return null;
  const data = await readProductionWorkbench(project, { workspaceRoot });
  const index = await readProductionWorkbenchIndex(project) ?? projectProductionWorkbenchIndex(data);
  const upsertKeys = new Set(relevantAfterKeys(mutation));
  const invalidatedKeys = [...new Set([...mutation.removedKeys, ...upsertKeys])].sort();
  const workspaceUpserts = data.assets.filter(asset => upsertKeys.has(asset.key))
    .map(asset => projectProductionWorkbenchWorkspace(data, asset));
  const changeSet = {
    schemaVersion: 1,
    projectId: project.projectId,
    operationId: mutation.operationId,
    sourceRevision: mutation.sourceRevision,
    targetRevision: mutation.targetRevision,
    dataRevision: data.revision,
    keyMappings: mutation.keyMappings,
    index: {
      revision: index.revision,
      sourceKind: index.sourceKind,
      assetCount: index.assetCount,
      categoryCounts: index.categoryCounts,
      review: index.review,
      production: index.production,
      removedKeys: mutation.removedKeys,
      upserts: index.items.filter(item => upsertKeys.has(item.key))
    },
    review: { entityTargets: data.review.entityTargets },
    workspaces: { invalidatedKeys, upserts: workspaceUpserts },
    evidence: { invalidatedAssetKeys: invalidatedKeys }
  };
  try {
    await ensureSafeDirectory(project.projectRoot, receiptRoot(project.projectRoot));
    const target = receiptPath(project.projectRoot, mutation.operationId);
    await assertSafePath(project.projectRoot, target, { type: 'file', mayBeMissing: true });
    await writeJsonFileAtomic(target, { ...changeSet, hash: productionDigest(changeSet) });
  } catch { /* disposable reconciliation receipt; an authoritative review commit stays committed */ }
  return changeSet;
}

export async function readProductionWorkbenchChangeSetReceipt(project, operationId) {
  if (typeof operationId !== 'string' || !operationId.trim() || operationId.length > 200) return null;
  const { value } = await readIdentityJson(project.projectRoot, receiptPath(project.projectRoot, operationId));
  if (!value) return null;
  const { hash, ...changeSet } = value;
  if (changeSet.schemaVersion !== 1 || changeSet.projectId !== project.projectId
    || changeSet.operationId !== operationId || hash !== productionDigest(changeSet)) return null;
  return changeSet;
}
