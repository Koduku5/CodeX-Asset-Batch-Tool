export const PENDING_REBUILD_CONFIG_VERSION = 1;

const SHEET_ORDER = Object.freeze(['角色', '生物', '群演', '场景', '道具']);
const SHEETS = new Set(SHEET_ORDER);
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const RUN_ID_PATTERN = /^builtin-run-[a-f0-9]{32}$/u;
const PROMPT_PRESET_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,159}$/u;
const EXACT_KEYS = Object.freeze([
  'version',
  'pendingRunId',
  'confirmedAt',
  'completionPolicy',
  'promptPresetId',
  'basePromptFingerprint',
  'styleFingerprint',
  'referenceFingerprint',
  'enabledSheets',
  'generationLimit',
  'batchFingerprint',
  'candidateFingerprint',
  'createdAt'
]);

const isRecord = (value) => value !== null && typeof value === 'object'
  && !Array.isArray(value);

const exactKeys = (value, expected) => isRecord(value)
  && Object.keys(value).sort().join('\0') === [...expected].sort().join('\0');

const fail = (message) => {
  throw new Error(`待自动重建配置无效：${message}`);
};

const canonicalTime = (value, label) => {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))
    || new Date(value).toISOString() !== value) {
    fail(`${label} 必须是 canonical ISO-8601 UTC 时间`);
  }
  return value;
};

const fingerprint = (value, label) => {
  if (typeof value !== 'string' || !SHA256_PATTERN.test(value)) {
    fail(`${label} 必须是小写 SHA-256`);
  }
  return value;
};

const enabledSheets = (value) => {
  if (!Array.isArray(value) || value.length < 1
    || value.length > SHEET_ORDER.length
    || new Set(value).size !== value.length
    || value.some((sheetName) => !SHEETS.has(sheetName))) {
    fail('enabledSheets 无效');
  }
  const ordered = SHEET_ORDER.filter((sheetName) => value.includes(sheetName));
  if (ordered.join('\0') !== value.join('\0')) fail('enabledSheets 顺序无效');
  return Object.freeze(ordered);
};

export const validatePendingRebuildConfig = (value) => {
  if (!exactKeys(value, EXACT_KEYS) || value.version !== PENDING_REBUILD_CONFIG_VERSION) {
    fail('字段不完整、包含未知字段或版本不受支持');
  }
  if (value.completionPolicy !== 'rebuild') fail('completionPolicy 必须固定为 rebuild');
  if (typeof value.pendingRunId !== 'string' || !RUN_ID_PATTERN.test(value.pendingRunId)) {
    fail('pendingRunId 无效');
  }
  if (typeof value.promptPresetId !== 'string'
    || !PROMPT_PRESET_ID_PATTERN.test(value.promptPresetId)) {
    fail('promptPresetId 无效');
  }
  if (!Number.isSafeInteger(value.generationLimit)
    || value.generationLimit < 0 || value.generationLimit > 100_000) {
    fail('generationLimit 无效');
  }
  return Object.freeze({
    version: PENDING_REBUILD_CONFIG_VERSION,
    pendingRunId: value.pendingRunId,
    confirmedAt: canonicalTime(value.confirmedAt, 'confirmedAt'),
    completionPolicy: 'rebuild',
    promptPresetId: value.promptPresetId,
    basePromptFingerprint: fingerprint(value.basePromptFingerprint, 'basePromptFingerprint'),
    styleFingerprint: fingerprint(value.styleFingerprint, 'styleFingerprint'),
    referenceFingerprint: fingerprint(value.referenceFingerprint, 'referenceFingerprint'),
    enabledSheets: enabledSheets(value.enabledSheets),
    generationLimit: value.generationLimit,
    batchFingerprint: fingerprint(value.batchFingerprint, 'batchFingerprint'),
    candidateFingerprint: fingerprint(value.candidateFingerprint, 'candidateFingerprint'),
    createdAt: canonicalTime(value.createdAt, 'createdAt')
  });
};

export const createPendingRebuildConfig = (input) => validatePendingRebuildConfig({
  version: PENDING_REBUILD_CONFIG_VERSION,
  pendingRunId: input?.pendingRunId,
  confirmedAt: input?.confirmedAt,
  completionPolicy: input?.completionPolicy ?? 'rebuild',
  promptPresetId: input?.promptPresetId,
  basePromptFingerprint: input?.basePromptFingerprint,
  styleFingerprint: input?.styleFingerprint,
  referenceFingerprint: input?.referenceFingerprint,
  enabledSheets: input?.enabledSheets,
  generationLimit: input?.generationLimit,
  batchFingerprint: input?.batchFingerprint,
  candidateFingerprint: input?.candidateFingerprint,
  createdAt: input?.createdAt
});

export const pendingRebuildPreparationKey = (run) => run?.pendingRebuildPreparation
  ? `${run.runId}\0${run.pendingRebuildPreparation.pendingRunId}`
  : null;

export const pendingRebuildPreparationJobKey = (projectId, key) => `${projectId}\0${key}`;

export const samePendingRebuildPreparation = (run, expectedRunId, expected) => (
  run?.runId === expectedRunId
  && run?.postCancelIntent === 'rebuild'
  && run?.desiredState === 'cancelled'
  && run?.pendingRebuildPreparation?.pendingRunId === expected.pendingRunId
  && run.pendingRebuildPreparation.confirmedAt === expected.confirmedAt
  && run.pendingRebuildPreparation.requestedAt === expected.requestedAt
  && run.pendingRebuildPreparation.deadlineAt === expected.deadlineAt
);

export const shutdownPendingRebuildPreparations = async (
  pendingJobs,
  shutdownClassificationTasks
) => {
  const jobs = [...pendingJobs.values()];
  for (const job of jobs) {
    job.controller.abort(Object.assign(new Error('内置出图监督器正在关闭'), {
      code: 'BUILTIN_GENERATION_SUPERVISOR_STOPPING'
    }));
  }
  await Promise.allSettled(jobs.map(({ promise }) => promise));
  return shutdownClassificationTasks();
};
