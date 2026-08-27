import {
  failManagedWorkspace,
  validateManagedLane,
  validateManagedProjectId
} from './contracts.mjs';

export const MANAGED_CODEX_THREAD_TITLE_MAX_LENGTH = 120;
export const MANAGED_CODEX_THREAD_FIELD_MAX_LENGTH = 32;
export const MANAGED_CODEX_TURN_INPUT_MAX_LENGTH = 1_000_000;

export const MANAGED_CODEX_WARNING_PREFIX = [
  '此任务由 KA Asset Batch Tool 自动管理。',
  '请勿在 Codex 中继续对话、归档、删除或终止；',
  '暂停、取消、恢复和重建请返回 KA 应用操作。'
].join('\n');

const LANE_TITLES = Object.freeze({
  generation: '普通出图',
  'gallery-revision': '图库返修',
  'gallery-derivation': '三视图衍生'
});

const TITLE_STATES = Object.freeze({
  running: Object.freeze({ prefix: '【请勿操作】', suffix: '运行中' }),
  completed: Object.freeze({ prefix: '【已完成】', suffix: null }),
  cancelled: Object.freeze({ prefix: '【已取消】', suffix: null }),
  isolated: Object.freeze({ prefix: '【已隔离】', suffix: null }),
  blocked: Object.freeze({ prefix: '【待处理】', suffix: '落库证据冲突' })
});

const codePoints = (value) => Array.from(value);
const codePointLength = (value) => codePoints(value).length;
const truncateCodePoints = (value, maximum) => codePoints(value).slice(0, maximum).join('');

const cleanTitleField = (value, label) => {
  if (typeof value !== 'string') {
    failManagedWorkspace('INVALID_MANAGED_THREAD_TITLE', `${label} 必须是字符串`, {
      scope: 'thread',
      state: 'environment_blocked'
    });
  }
  const cleaned = value
    .normalize('NFC')
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!cleaned) {
    failManagedWorkspace('INVALID_MANAGED_THREAD_TITLE', `${label} 清理后不能为空`, {
      scope: 'thread',
      state: 'environment_blocked'
    });
  }
  return truncateCodePoints(cleaned, MANAGED_CODEX_THREAD_FIELD_MAX_LENGTH);
};

export const resolveShortManagedProjectId = ({
  projectId,
  minimumLength = 4,
  maximumLength = 16,
  isCollision = () => false
}) => {
  const immutableId = validateManagedProjectId(projectId);
  if (!Number.isSafeInteger(minimumLength) || minimumLength < 4
    || !Number.isSafeInteger(maximumLength) || maximumLength < minimumLength
    || maximumLength > 32
    || typeof isCollision !== 'function') {
    throw new TypeError('managed short project-id options are invalid');
  }
  const compact = immutableId.replaceAll('-', '');
  const finalLength = Math.min(maximumLength, compact.length);
  const initialLength = Math.min(minimumLength, finalLength);
  for (let length = initialLength; length <= finalLength; length += 1) {
    const candidate = compact.slice(0, length);
    if (isCollision(candidate, immutableId) !== true) return candidate;
  }
  failManagedWorkspace(
    'MANAGED_SHORT_PROJECT_ID_COLLISION',
    '短项目 ID 在允许长度内仍然冲突',
    { scope: 'thread', state: 'environment_blocked' }
  );
};

const composeTitle = ({ prefix, projectName, shortProjectId, laneTitle, assetLabel, suffix }) => [
  `${prefix}${projectName} [${shortProjectId}]`,
  laneTitle,
  assetLabel,
  ...(suffix ? [suffix] : [])
].join('｜');

export const buildManagedThreadTitle = ({
  projectName,
  projectId,
  lane,
  assetLabel,
  state = 'running',
  blockedReason = null,
  shortProjectIdOptions = undefined
}) => {
  const laneId = validateManagedLane(lane);
  const titleState = TITLE_STATES[state];
  if (!titleState) {
    failManagedWorkspace('INVALID_MANAGED_THREAD_TITLE_STATE', '线程标题状态无效', {
      scope: 'thread',
      state: 'environment_blocked'
    });
  }
  let safeProjectName = cleanTitleField(projectName, '项目名');
  let safeAssetLabel = cleanTitleField(assetLabel, '资产标签');
  const shortProjectId = resolveShortManagedProjectId({
    projectId,
    ...(shortProjectIdOptions ?? {})
  });
  const suffix = state === 'blocked' && blockedReason !== null
    ? cleanTitleField(blockedReason, '待处理原因')
    : titleState.suffix;
  let title = composeTitle({
    prefix: titleState.prefix,
    projectName: safeProjectName,
    shortProjectId,
    laneTitle: LANE_TITLES[laneId],
    assetLabel: safeAssetLabel,
    suffix
  });
  while (codePointLength(title) > MANAGED_CODEX_THREAD_TITLE_MAX_LENGTH
    && codePointLength(safeAssetLabel) > 1) {
    safeAssetLabel = truncateCodePoints(safeAssetLabel, codePointLength(safeAssetLabel) - 1);
    title = composeTitle({
      prefix: titleState.prefix,
      projectName: safeProjectName,
      shortProjectId,
      laneTitle: LANE_TITLES[laneId],
      assetLabel: safeAssetLabel,
      suffix
    });
  }
  while (codePointLength(title) > MANAGED_CODEX_THREAD_TITLE_MAX_LENGTH
    && codePointLength(safeProjectName) > 1) {
    safeProjectName = truncateCodePoints(safeProjectName, codePointLength(safeProjectName) - 1);
    title = composeTitle({
      prefix: titleState.prefix,
      projectName: safeProjectName,
      shortProjectId,
      laneTitle: LANE_TITLES[laneId],
      assetLabel: safeAssetLabel,
      suffix
    });
  }
  if (codePointLength(title) > MANAGED_CODEX_THREAD_TITLE_MAX_LENGTH) {
    failManagedWorkspace('MANAGED_THREAD_TITLE_TOO_LONG', '线程标题无法安全截断到 120 字符', {
      scope: 'thread',
      state: 'environment_blocked'
    });
  }
  return title;
};

export const buildManagedWarningPrefix = () => MANAGED_CODEX_WARNING_PREFIX;

export const buildManagedWarningPrefixedInput = (businessInput) => {
  if (typeof businessInput !== 'string' || !businessInput || businessInput.includes('\0')) {
    failManagedWorkspace('INVALID_MANAGED_TURN_INPUT', '业务 turn 输入必须是非空且不含 NUL 的字符串', {
      scope: 'thread',
      state: 'environment_blocked'
    });
  }
  const result = `${MANAGED_CODEX_WARNING_PREFIX}\n\n${businessInput}`;
  if (codePointLength(result) > MANAGED_CODEX_TURN_INPUT_MAX_LENGTH) {
    failManagedWorkspace('MANAGED_TURN_INPUT_TOO_LONG', '带警示前缀的业务 turn 输入超过长度限制', {
      scope: 'thread',
      state: 'environment_blocked'
    });
  }
  return result;
};
