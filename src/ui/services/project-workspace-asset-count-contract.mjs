import {
  exactKeys,
  fail,
  isRecord,
  nonNegativeInteger,
  nullableText,
  nullableTimestamp,
  ownKeys,
  shortText,
} from './project-workspace-contract-primitives.mjs';

const MODES = new Set(['unavailable', 'candidate', 'formal', 'partial']);
const PHASES = new Set(['observation', 'identity', 'visual', 'production', 'published']);
const TYPES = ['characters', 'creatures', 'crowds', 'scenes', 'props'];
const RUN_ID_PATTERN = /^[A-Za-z0-9._-]{1,160}$/u;

export function validateAssetCounts(value) {
  exactKeys(value, [
    'known', 'mode', 'phase', 'byType', 'total', 'worldFacts', 'runId', 'updatedAt'
  ], [], 'snapshot.assetCounts');
  if (typeof value.known !== 'boolean') fail('INVALID_RESPONSE', 'snapshot.assetCounts.known 必须是布尔值');
  if (!MODES.has(value.mode)) fail('INVALID_RESPONSE', 'snapshot.assetCounts.mode 无效');
  if (!isRecord(value.byType)) fail('INVALID_RESPONSE', 'snapshot.assetCounts.byType 必须是对象');
  const unknownTypes = ownKeys(value.byType).filter((key) => !TYPES.includes(key));
  if (unknownTypes.length) fail('INVALID_RESPONSE', 'snapshot.assetCounts.byType 含未知分类');
  const byType = Object.fromEntries(ownKeys(value.byType).map((key) => [
    key,
    nonNegativeInteger(value.byType[key], `snapshot.assetCounts.byType.${key}`)
  ]));
  const total = nonNegativeInteger(value.total, 'snapshot.assetCounts.total', { nullable: true });
  const worldFacts = nonNegativeInteger(value.worldFacts, 'snapshot.assetCounts.worldFacts', { nullable: true });
  const phase = value.phase === null ? null : shortText(value.phase, 'snapshot.assetCounts.phase', { max: 32 });
  const runId = nullableText(value.runId, 'snapshot.assetCounts.runId', 160);
  const updatedAt = nullableTimestamp(value.updatedAt, 'snapshot.assetCounts.updatedAt');
  const complete = TYPES.every((key) => Object.hasOwn(byType, key));
  if (value.mode === 'candidate' || value.mode === 'formal') {
    if (!value.known || !complete || total === null
      || total !== Object.values(byType).reduce((sum, count) => sum + count, 0)) {
      fail('INVALID_RESPONSE', '完整资产计数状态与五类总数不一致');
    }
  } else if (value.known || total !== null) {
    fail('INVALID_RESPONSE', '非完整资产计数不得标记为已知或携带总数');
  }
  if (value.mode === 'unavailable'
    && (ownKeys(byType).length || phase !== null || runId !== null || updatedAt !== null || worldFacts !== null)) {
    fail('INVALID_RESPONSE', '不可用资产计数不得携带来源状态');
  }
  if (value.mode === 'partial'
    && (ownKeys(byType).length === 0 || complete || phase !== 'published' || updatedAt === null)) {
    fail('INVALID_RESPONSE', '部分资产计数状态无效');
  }
  if (value.mode === 'candidate' && (!PHASES.has(phase) || phase === 'published'
    || worldFacts !== null || runId === null || updatedAt === null)) {
    fail('INVALID_RESPONSE', '候选资产计数阶段无效');
  }
  if (value.mode === 'formal' && (phase !== 'published' || updatedAt === null)) {
    fail('INVALID_RESPONSE', '正式资产计数阶段无效');
  }
  if (runId !== null && !RUN_ID_PATTERN.test(runId)) {
    fail('INVALID_RESPONSE', 'snapshot.assetCounts.runId 无效');
  }
  return {
    known: value.known,
    mode: value.mode,
    phase,
    byType,
    total,
    worldFacts,
    runId,
    updatedAt
  };
}
