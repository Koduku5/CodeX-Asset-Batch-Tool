import { dirname, join } from 'node:path';
import { screenplayPipelinePaths, fail } from './contracts.mjs';
import { readBoundedImmutableJson } from './immutable-json-store-support.mjs';
import { jsonSha256 } from './episode-candidate-schema.mjs';

export async function readDirectorySeriesSnapshot(projectRoot, sourceFingerprint) {
  const path = join(dirname(screenplayPipelinePaths(projectRoot).formalAssets), 'asset-matching', 'series-snapshot.json');
  let frozen;
  try { frozen = await readBoundedImmutableJson(path, { errorCode: 'SERIES_SNAPSHOT_INVALID', label: '冻结系列快照' }); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (frozen.sourceFingerprint !== sourceFingerprint) fail('SERIES_SNAPSHOT_INVALID', '系列快照与本次原文不一致');
  return frozen.settings.enabled ? frozen.snapshot : null;
}

// Frozen external definitions are queryable, but do not count as this season's
// assets until an actual occurrence explicitly binds to them.
export function directoryWithSeries(directory, snapshot, sourceFingerprint) {
  if (!snapshot) return directory;
  const entities = [...(directory?.entities ?? [])];
  const visuals = [...(directory?.visuals ?? [])];
  for (const entity of snapshot.entities.filter(entity => !entity.retired)) {
    if (!entities.some(item => item.entityId === entity.entityId)) entities.push({
      entityId: entity.entityId, category: entity.category, name: entity.name,
      aliases: (entity.aliases ?? []).map(alias => ({ name: alias.name, evidence: [] })),
      identityFacts: [], relationships: [], evidence: [], seriesEntityId: entity.entityId
    });
  }
  for (const visual of [...snapshot.visuals].sort((a, b) => b.version - a.version)
    .filter(visual => !visual.retired && entities.some(entity => entity.entityId === visual.entityId))) {
    if (!visuals.some(item => item.visualId === visual.visualId)) visuals.push({
      entityId: visual.entityId, visualId: visual.visualId, category: visual.category,
      label: visual.name, assetName: visual.name, visualDescription: visual.scriptSetting ?? '', evidence: [],
      seriesVisual: { entityId: visual.entityId, visualId: visual.visualId, version: visual.version,
        sourceAssetId: visual.sourceAssetId, sourceProjectId: visual.sourceProjectId }
    });
  }
  return { ...directory, revision: directory?.revision ?? null, sourceFingerprint,
    committedEpisodes: directory?.committedEpisodes ?? 0, assertions: directory?.assertions ?? [],
    bindings: directory?.bindings ?? [], entities, visuals, seriesSnapshotHash: jsonSha256(snapshot) };
}
