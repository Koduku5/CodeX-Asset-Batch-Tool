import { randomUUID } from 'node:crypto';
import { dirname, join, relative } from 'node:path';
import { prepareCurrentPublicationCandidate } from './current-publication-candidate.mjs';
import { observeExpectedPngIdentity } from './gallery-output-observation.mjs';
import { sameFileIdentity } from './publication-identity.mjs';
import { projectPath } from './path-safety.mjs';
import { imageGroupIdForReceipt, makePrimaryImageGroupId } from './service-contracts.mjs';
import { assertStableOutputPathOwnership, chooseStableOutputPath, galleryNamespaceKey } from './stable-output-paths.mjs';
import { readLegacySeriesReferences } from './legacy-series-references.mjs';

const initialCurrent = (versions) => {
  const declared = versions.filter((receipt) => receipt.storedStatus === 'current');
  return [...(declared.length ? declared : versions)].sort((a, b) =>
    Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.imageId.localeCompare(a.imageId))[0];
};

// Binding changes group membership, not immutable version identities. Only a
// newly formed/conflicting output gets a private, exclusively created mirror;
// no previously occupied path is overwritten or treated as ours by equal bytes.
export async function planBindingCurrent({ projectRoot, receipts, saved, nowIso, beforeWrite,
  maybeFault = async () => {} }) {
  const references = await readLegacySeriesReferences(projectRoot);
  const projected = new Map([...receipts].map(([id, receipt]) => [id,
    { ...receipt, groupId: imageGroupIdForReceipt(receipt) }]));
  const groups = new Map();
  for (const receipt of projected.values()) {
    if ((receipt.outputPurpose ?? 'primary') !== 'primary' || references.has(receipt.imageId)) continue;
    const group = groups.get(receipt.groupId) ?? [];
    group.push(receipt); groups.set(receipt.groupId, group);
  }
  const next = { version: 1, approvedImageIds: [], sourceIdentityByImageId: {}, unownedSourceImageIds: [],
    restoredHistoryImageIds: [], ...structuredClone(saved), updatedAt: nowIso };
  for (const key of ['currentByAsset', 'primaryGroupByAsset', 'currentByGroup', 'outputByGroup',
    'outputIdentityByGroup', 'unownedOutputByGroup', 'missingOutputByGroup', 'legacyUnsyncedOutputByGroup']) next[key] ??= {};
  for (const [assetKey, groupId] of Object.entries(next.primaryGroupByAsset)) {
    if (groups.has(groupId)) continue;
    delete next.primaryGroupByAsset[assetKey]; delete next.currentByAsset[assetKey];
    for (const key of ['currentByGroup', 'outputByGroup', 'outputIdentityByGroup',
      'unownedOutputByGroup', 'missingOutputByGroup', 'legacyUnsyncedOutputByGroup']) delete next[key][groupId];
  }
  const selectedBefore = new Set(Object.values(saved?.currentByGroup ?? {}));
  const sourceGroups = new Map();
  for (const receipt of projected.values()) {
    const key = galleryNamespaceKey(receipt.source.path);
    const owners = sourceGroups.get(key) ?? new Set();
    owners.add(receipt.groupId); sourceGroups.set(key, owners);
  }
  const prepared = [];
  let needsRepair = false;
  for (const [groupId, versions] of groups) {
    const assetKey = versions[0].assetKey;
    const current = versions.find((item) => item.imageId === saved?.currentByGroup?.[groupId])
      ?? versions.find((item) => selectedBefore.has(item.imageId)) ?? initialCurrent(versions);
    next.currentByAsset[assetKey] = current.imageId;
    next.primaryGroupByAsset[assetKey] = makePrimaryImageGroupId(assetKey);
    next.currentByGroup[groupId] = current.imageId;
    const requested = saved?.outputByGroup?.[groupId];
    const path = chooseStableOutputPath(versions, requested, current.imageId);
    const pathKey = galleryNamespaceKey(path);
    const otherSource = [...(sourceGroups.get(pathKey) ?? [])].some((owner) => owner !== groupId);
    const otherOutput = Object.entries(next.outputByGroup).some(([owner, output]) =>
      owner !== groupId && galleryNamespaceKey(output) === pathKey);
    const newlyFormed = !requested || saved?.currentByGroup?.[groupId] !== current.imageId;
    if (!otherSource && !otherOutput && !newlyFormed) continue;
    needsRepair = true;
    const observed = await observeExpectedPngIdentity(projectRoot, path, current.source);
    const proven = observed.identity && (
      Object.entries(saved?.outputByGroup ?? {}).some(([owner, output]) => galleryNamespaceKey(output) === pathKey
        && sameFileIdentity(saved?.outputIdentityByGroup?.[owner], observed.identity))
      || (path === current.source.path && sameFileIdentity(saved?.sourceIdentityByImageId?.[current.imageId], observed.identity)));
    let outputPath = path;
    let identity = observed.identity;
    if (otherSource || otherOutput || !proven) {
      const prefix = '.gallery-binding-';
      const candidatePath = join(dirname(projectPath(projectRoot, current.source.path).absolute),
        `${prefix}${randomUUID()}`, 'candidate.png');
      await beforeWrite?.();
      const created = await prepareCurrentPublicationCandidate({ projectRoot, candidatePath,
        candidatePrefix: prefix, blobPath: projectPath(projectRoot, current.blobPath).absolute,
        expectedSnapshot: current.source, maybeFault });
      outputPath = relative(projectRoot, candidatePath).replaceAll('\\', '/');
      identity = created.identity;
      prepared.push({ imageId: current.imageId, path: outputPath, identity, ownership: created.ownership });
    }
    next.outputByGroup[groupId] = outputPath;
    next.outputIdentityByGroup[groupId] = identity;
    for (const key of ['unownedOutputByGroup', 'missingOutputByGroup', 'legacyUnsyncedOutputByGroup']) delete next[key][groupId];
  }
  assertStableOutputPathOwnership(projected, next.outputByGroup);
  return { current: next, prepared, needsRepair };
}
