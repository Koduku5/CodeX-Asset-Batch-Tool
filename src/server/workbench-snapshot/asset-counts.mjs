const PUBLIC_TYPES = Object.freeze(['characters', 'creatures', 'crowds', 'scenes', 'props']);
const PROJECTION_TYPES = Object.freeze({
  characters: 'characters',
  creatures: 'creatures',
  extras: 'crowds',
  scenes: 'scenes',
  props: 'props'
});
const PROJECTION_PHASES = new Set(['observation', 'identity', 'visual', 'production', 'published']);
const RUN_ID_PATTERN = /^[A-Za-z0-9._-]{1,160}$/u;
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const EXTERNAL_SHEET_TYPES = Object.freeze({
  角色: 'characters',
  生物: 'creatures',
  群演: 'crowds',
  场景: 'scenes',
  道具: 'props'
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
    || !['candidate', 'formal'].includes(value.mode)
    || !PROJECTION_PHASES.has(value.phase)
    || (value.mode === 'formal') !== (value.phase === 'published')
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

const formalCounts = ({ recordResults, worldRecords, reading }) => {
  const byType = {};
  const observedTimes = [];
  for (const { key, value, source } of recordResults) {
    const count = countRecords(value);
    if (count !== null) {
      byType[key] = count;
      if (Number.isFinite(source?.mtimeMs)) observedTimes.push(source.mtimeMs);
    }
  }
  const available = ownKeys(byType).length;
  if (available === 0) return unavailable();
  const complete = PUBLIC_TYPES.every((key) => Object.hasOwn(byType, key));
  const worldFacts = countRecords(worldRecords);
  const runId = reading?.status === 'complete' && RUN_ID_PATTERN.test(String(reading?.assetEngineRunId ?? ''))
    ? reading.assetEngineRunId : null;
  const updatedAt = observedTimes.length
    ? new Date(Math.max(...observedTimes)).toISOString()
    : null;
  return {
    known: complete,
    mode: complete ? 'formal' : 'partial',
    phase: 'published',
    byType,
    total: complete ? Object.values(byType).reduce((sum, count) => sum + count, 0) : null,
    worldFacts,
    runId,
    updatedAt
  };
};

export function deriveAssetCounts({
  projection,
  reading,
  recordResults,
  worldRecords,
  warnings
}) {
  if (pendingAssetEngineRun(reading)) {
    return candidateCounts({ projection, reading, warnings }) ?? unavailable();
  }
  return formalCounts({ recordResults, worldRecords, reading });
}

export function deriveExternalAssetCounts({ queue, registration, warnings }) {
  if (!isObject(registration)
    || !Number.isSafeInteger(registration.assetCount)
    || registration.assetCount < 1
    || !Array.isArray(queue?.items)
    || queue.items.length !== registration.assetCount) {
    warnings.push('EXTERNAL_ASSET_COUNTS_INVALID');
    return null;
  }
  const byType = Object.fromEntries(PUBLIC_TYPES.map((type) => [type, 0]));
  const keys = new Set();
  for (const item of queue.items) {
    const key = typeof item?.key === 'string' ? item.key.trim() : '';
    const type = EXTERNAL_SHEET_TYPES[item?.sheetName];
    if (!key || keys.has(key) || !type) {
      warnings.push('EXTERNAL_ASSET_COUNTS_INVALID');
      return null;
    }
    keys.add(key);
    byType[type] += 1;
  }
  return {
    known: true,
    mode: 'formal',
    phase: 'published',
    byType,
    total: registration.assetCount,
    worldFacts: null,
    runId: null,
    updatedAt: safeTimestamp(registration.registeredAt)
  };
}

export const ASSET_COUNT_MODES = Object.freeze(['unavailable', 'candidate', 'formal', 'partial']);
