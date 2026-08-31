import { validateCurrentFormalAssetsDocument } from '../../../engine/scripts/lib/formal-assets-contract.mjs';

const PUBLIC_TYPES = Object.freeze(['characters', 'creatures', 'crowds', 'scenes', 'props']);
const PROJECTION_TYPES = Object.freeze({
  characters: 'characters',
  creatures: 'creatures',
  extras: 'crowds',
  scenes: 'scenes',
  props: 'props'
});
const PROJECTION_PHASES = new Set(['observation', 'identity', 'visual', 'production']);
const RUN_ID_PATTERN = /^[A-Za-z0-9._-]{1,160}$/u;
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const FORMAL_CATEGORY_TYPES = Object.freeze({
  characters: 'characters', creatures: 'creatures', extras: 'crowds', scenes: 'scenes', props: 'props'
});

const isObject = (value) => value && typeof value === 'object' && !Array.isArray(value);
const ownKeys = (value) => Object.keys(value);
const exactKeys = (value, expected) => isObject(value)
  && ownKeys(value).length === expected.length
  && expected.every((key) => Object.hasOwn(value, key));
const countRecords = (value) => Array.isArray(value) ? value.length
  : Array.isArray(value?.records) ? value.records.length
    : Array.isArray(value?.items) ? value.items.length : null;
const safeCount = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null;
const safeTimestamp = (value) => typeof value === 'string' && Number.isFinite(Date.parse(value))
  ? new Date(value).toISOString() : null;

const unavailable = () => ({
  known: false,
  mode: 'unavailable',
  phase: null,
  byType: {},
  total: null,
  worldFacts: null,
  runId: null,
  updatedAt: null
});

const validateProjection = (value) => {
  const keys = ['schemaVersion', 'runId', 'sourceSha256', 'mode', 'phase', 'byType', 'total', 'updatedAt'];
  if (!exactKeys(value, keys)
    || value.schemaVersion !== 1
    || !RUN_ID_PATTERN.test(value.runId)
    || !SHA256_PATTERN.test(value.sourceSha256)
    || value.mode !== 'candidate'
    || !PROJECTION_PHASES.has(value.phase)
    || !exactKeys(value.byType, ownKeys(PROJECTION_TYPES))) return null;
  const byType = {};
  for (const [projectionType, publicType] of Object.entries(PROJECTION_TYPES)) {
    const count = safeCount(value.byType[projectionType]);
    if (count === null) return null;
    byType[publicType] = count;
  }
  const total = safeCount(value.total);
  const updatedAt = safeTimestamp(value.updatedAt);
  if (total === null || total !== Object.values(byType).reduce((sum, count) => sum + count, 0)
    || updatedAt === null) return null;
  return { ...value, byType, total, updatedAt };
};

const pendingAssetEngineRun = (reading) => Number(reading?.assetEngineProtocolVersion) === 1
  && typeof reading?.assetEngineRunId === 'string'
  && reading.assetEngineRunId.length > 0
  && reading?.status !== 'complete';

const candidateCounts = ({ projection, reading, warnings }) => {
  const runId = typeof reading?.assetEngineRunId === 'string' ? reading.assetEngineRunId : null;
  const sourceSha256 = typeof reading?.sourceSha256 === 'string' ? reading.sourceSha256 : null;
  if (projection === null) {
    warnings.push('ASSET_COUNT_PROJECTION_MISSING');
    return null;
  }
  const validated = validateProjection(projection);
  if (!validated) {
    warnings.push('ASSET_COUNT_PROJECTION_INVALID');
    return null;
  }
  if (validated.runId !== runId || validated.sourceSha256 !== sourceSha256) {
    warnings.push('ASSET_COUNT_PROJECTION_STALE');
    return null;
  }
  if (validated.mode !== 'candidate') {
    warnings.push('ASSET_COUNT_PROJECTION_STATE_MISMATCH');
    return null;
  }
  return {
    known: true,
    mode: 'candidate',
    phase: validated.phase,
    byType: validated.byType,
    total: validated.total,
    worldFacts: null,
    runId: validated.runId,
    updatedAt: validated.updatedAt
  };
};

const formalCounts = ({ formalAssets, formalAssetsSource, worldRecords, reading, warnings }) => {
  if (formalAssets === null) return unavailable();
  try {
    validateCurrentFormalAssetsDocument(formalAssets);
  } catch {
    warnings.push('CURRENT_FORMAL_ASSETS_INVALID');
    return unavailable();
  }
  const byType = Object.fromEntries(PUBLIC_TYPES.map((type) => [type, 0]));
  for (const asset of formalAssets.assets) byType[FORMAL_CATEGORY_TYPES[asset.category]] += 1;
  const worldFacts = countRecords(worldRecords);
  const runId = reading?.status === 'complete' && RUN_ID_PATTERN.test(String(reading?.assetEngineRunId ?? ''))
    ? reading.assetEngineRunId : null;
  const updatedAt = Number.isFinite(formalAssetsSource?.mtimeMs)
    ? new Date(formalAssetsSource.mtimeMs).toISOString() : null;
  return {
    known: true,
    mode: 'formal',
    phase: 'current',
    byType,
    total: formalAssets.assets.length,
    worldFacts,
    runId,
    updatedAt
  };
};

export function deriveAssetCounts({
  projection,
  reading,
  formalAssets,
  formalAssetsSource,
  worldRecords,
  warnings
}) {
  if (pendingAssetEngineRun(reading)) {
    return candidateCounts({ projection, reading, warnings }) ?? unavailable();
  }
  return formalCounts({ formalAssets, formalAssetsSource, worldRecords, reading, warnings });
}

export const ASSET_COUNT_MODES = Object.freeze(['unavailable', 'candidate', 'formal', 'partial']);
