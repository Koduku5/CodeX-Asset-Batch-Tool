import { createHash } from 'node:crypto';

export const MANAGED_CODEX_WORKSPACE_VERSION = 1;
export const MANAGED_CODEX_WORKSPACE_BASENAME = 'KA后台任务-请勿操作';
export const MANAGED_CODEX_WORKSPACE_README_FILENAME = 'README-请勿操作.txt';
export const MANAGED_CODEX_WORKSPACE_IDENTITY_FILENAME = '.ka-managed-workspace.v1.json';
export const MANAGED_CODEX_CLAIM_IDENTITY_FILENAME = '.ka-claim-staging.v1.json';

export const MANAGED_CODEX_WORKSPACE_README = [
  '⚠ KA Asset Batch Tool 自动出图后台工作区｜请勿操作',
  '',
  '此目录仅用于 KA Asset Batch Tool 管理 Codex 后台分类、出图、返修和衍生任务。',
  '请勿编辑、移动、替换或删除此目录中的文件，也不要把它当作业务项目或图库。',
  '暂停、取消、恢复和重建请返回 KA Asset Batch Tool 操作。',
  ''
].join('\n');

export const sha256Hex = (value) => createHash('sha256').update(value).digest('hex');

export const MANAGED_CODEX_WORKSPACE_README_SHA256 = sha256Hex(
  Buffer.from(MANAGED_CODEX_WORKSPACE_README, 'utf8')
);

export const MANAGED_CODEX_WORKSPACE_IDENTITY = Object.freeze({
  version: MANAGED_CODEX_WORKSPACE_VERSION,
  kind: 'ka-asset-batch-managed-codex-workspace',
  workspaceName: MANAGED_CODEX_WORKSPACE_BASENAME,
  readmeFilename: MANAGED_CODEX_WORKSPACE_README_FILENAME,
  readmeSha256: MANAGED_CODEX_WORKSPACE_README_SHA256
});

export const MANAGED_CODEX_WORKSPACE_IDENTITY_JSON = `${JSON.stringify(
  MANAGED_CODEX_WORKSPACE_IDENTITY,
  null,
  2
)}\n`;

export const MANAGED_CODEX_WORKSPACE_IDENTITY_SHA256 = sha256Hex(
  Buffer.from(MANAGED_CODEX_WORKSPACE_IDENTITY_JSON, 'utf8')
);

export const MANAGED_CODEX_LANES = Object.freeze([
  'generation',
  'gallery-revision',
  'gallery-derivation'
]);

export const MANAGED_CODEX_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;

const EXACT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,127}$/u;
const PROJECT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const INPUT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const FILE_EXTENSION_PATTERN = /^[a-z0-9]{1,10}$/u;
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;

export class ManagedCodexWorkspaceError extends Error {
  constructor(code, message, {
    cause = null,
    scope = 'global',
    state = 'environment_blocked'
  } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'ManagedCodexWorkspaceError';
    this.code = code;
    this.scope = scope;
    this.state = state;
  }

  toJSON() {
    return {
      version: MANAGED_CODEX_WORKSPACE_VERSION,
      state: this.state,
      scope: this.scope,
      code: this.code,
      message: this.message
    };
  }
}

export const failManagedWorkspace = (code, message, options = undefined) => {
  throw new ManagedCodexWorkspaceError(code, message, options);
};

const validateExactId = (value, label, pattern) => {
  if (typeof value !== 'string' || !pattern.test(value)) {
    failManagedWorkspace(
      'INVALID_MANAGED_WORKSPACE_ID',
      `${label} 必须是安全、不可变的 ASCII 标识`
    );
  }
  return value;
};

export const validateManagedProjectId = (value) => validateExactId(
  value,
  'projectId',
  PROJECT_ID_PATTERN
);

export const validateManagedExecutionId = (value) => validateExactId(
  value,
  'executionId',
  EXACT_ID_PATTERN
);

export const validateManagedClaimId = (value) => validateExactId(
  value,
  'claimId',
  EXACT_ID_PATTERN
);

export const validateManagedInputId = (value) => validateExactId(
  value,
  'inputId',
  INPUT_ID_PATTERN
);

export const validateManagedLane = (value) => {
  if (!MANAGED_CODEX_LANES.includes(value)) {
    failManagedWorkspace(
      'INVALID_MANAGED_WORKSPACE_LANE',
      `lane 必须是 ${MANAGED_CODEX_LANES.join('、')} 之一`
    );
  }
  return value;
};

export const validateManagedFileExtension = (value) => {
  if (typeof value !== 'string' || !FILE_EXTENSION_PATTERN.test(value)) {
    failManagedWorkspace(
      'INVALID_MANAGED_INPUT_EXTENSION',
      '文件扩展名必须是 1 到 10 位小写 ASCII 字母或数字',
      { scope: 'claim', state: 'integrity_blocked' }
    );
  }
  return value;
};

const exactKeys = (value, expected) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const actual = Object.keys(value).sort();
  return actual.length === expected.length
    && actual.every((key, index) => key === expected[index]);
};

export const assertExactObjectKeys = (value, keys, code, message, options = undefined) => {
  if (!exactKeys(value, [...keys].sort())) failManagedWorkspace(code, message, options);
  return value;
};

export const validateSourceFingerprint = (value, label = 'sourceFingerprint') => {
  assertExactObjectKeys(value, [
    'version', 'sha256', 'byteLength', 'mtimeNs', 'ctimeNs', 'device', 'inode'
  ], 'INVALID_SOURCE_FINGERPRINT', `${label} 结构无效`, {
    scope: 'claim',
    state: 'integrity_blocked'
  });
  if (value.version !== 1
    || typeof value.sha256 !== 'string'
    || !SHA256_PATTERN.test(value.sha256)
    || !Number.isSafeInteger(value.byteLength)
    || value.byteLength < 0
    || !['mtimeNs', 'ctimeNs', 'device', 'inode'].every(
      (key) => typeof value[key] === 'string' && /^\d+$/u.test(value[key])
    )) {
    failManagedWorkspace('INVALID_SOURCE_FINGERPRINT', `${label} 内容无效`, {
      scope: 'claim',
      state: 'integrity_blocked'
    });
  }
  return value;
};

export const sameSourceFingerprint = (left, right) => {
  validateSourceFingerprint(left, 'leftFingerprint');
  validateSourceFingerprint(right, 'rightFingerprint');
  return Object.keys(left).every((key) => left[key] === right[key]);
};
