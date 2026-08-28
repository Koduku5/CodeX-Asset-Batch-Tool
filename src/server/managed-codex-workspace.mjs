import { constants as fsConstants } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { isAbsolute, join, resolve } from 'node:path';

import {
  MANAGED_CODEX_CLAIM_IDENTITY_FILENAME,
  MANAGED_CODEX_RETENTION_MS,
  MANAGED_CODEX_WORKSPACE_BASENAME,
  MANAGED_CODEX_WORKSPACE_IDENTITY_FILENAME,
  MANAGED_CODEX_WORKSPACE_IDENTITY_JSON,
  MANAGED_CODEX_WORKSPACE_IDENTITY_SHA256,
  MANAGED_CODEX_WORKSPACE_README,
  MANAGED_CODEX_WORKSPACE_README_FILENAME,
  MANAGED_CODEX_WORKSPACE_README_SHA256,
  ManagedCodexWorkspaceError,
  assertExactObjectKeys,
  failManagedWorkspace,
  sameSourceFingerprint,
  sha256Hex,
  validateManagedClaimId,
  validateManagedExecutionId,
  validateManagedFileExtension,
  validateManagedInputId,
  validateManagedLane,
  validateManagedProjectId,
  validateSourceFingerprint
} from './managed-codex-workspace/contracts.mjs';
import {
  assertManagedPathInside,
  createManagedPathSafety,
  defaultManagedWorkspaceFileSystem,
  isManagedPathInside,
  validateCanonicalApplicationStateRoot
} from './managed-codex-workspace/path-safety.mjs';

export {
  MANAGED_CODEX_LANES,
  MANAGED_CODEX_RETENTION_MS,
  MANAGED_CODEX_WORKSPACE_BASENAME,
  MANAGED_CODEX_WORKSPACE_IDENTITY,
  MANAGED_CODEX_WORKSPACE_IDENTITY_FILENAME,
  MANAGED_CODEX_WORKSPACE_IDENTITY_JSON,
  MANAGED_CODEX_WORKSPACE_IDENTITY_SHA256,
  MANAGED_CODEX_WORKSPACE_README,
  MANAGED_CODEX_WORKSPACE_README_FILENAME,
  MANAGED_CODEX_WORKSPACE_README_SHA256,
  ManagedCodexWorkspaceError
} from './managed-codex-workspace/contracts.mjs';

export {
  MANAGED_CODEX_THREAD_FIELD_MAX_LENGTH,
  MANAGED_CODEX_THREAD_TITLE_MAX_LENGTH,
  MANAGED_CODEX_TURN_INPUT_MAX_LENGTH,
  MANAGED_CODEX_WARNING_PREFIX,
  buildManagedThreadTitle,
  buildManagedWarningPrefix,
  buildManagedWarningPrefixedInput,
  resolveShortManagedProjectId
} from './managed-codex-workspace/thread-display.mjs';

const DEFAULT_MAX_SOURCE_BYTES = 128 * 1024 * 1024;
const MAX_CONFIGURED_SOURCE_BYTES = 512 * 1024 * 1024;
const MAX_CLEANUP_CANDIDATES = 256;
const INPUT_ROLES = new Set(['source', 'reference']);
const PROTECTED_EVIDENCE_STATES = new Set([
  'active',
  'environment_blocked',
  'integrity_blocked',
  'project_integrity_blocked'
]);

const exactJson = (value) => `${JSON.stringify(value, null, 2)}\n`;

const dateIso = (value, label) => {
  if (typeof value !== 'string'
    || !Number.isFinite(Date.parse(value))
    || new Date(value).toISOString() !== value) {
    failManagedWorkspace('INVALID_MANAGED_RETENTION_CANDIDATE', `${label} 必须是有效 ISO 时间`);
  }
  return value;
};

const mapIoError = (error, label, options = undefined) => {
  if (error instanceof ManagedCodexWorkspaceError) throw error;
  const code = ['EACCES', 'EPERM', 'EROFS'].includes(error?.code)
    ? 'MANAGED_WORKSPACE_UNWRITABLE'
    : 'MANAGED_WORKSPACE_IO_FAILED';
  failManagedWorkspace(code, `${label}失败`, { cause: error, ...options });
};

const lstatOrNull = async (fileSystem, target) => {
  try {
    return await fileSystem.lstat(target, { bigint: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
};

const validateNow = (now) => {
  const value = now();
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new TypeError('managed workspace now() must return a valid Date');
  }
  return value;
};

const validateToken = (value) => {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9-]{8,100}$/u.test(value)) {
    throw new TypeError('managed workspace token factory returned an invalid token');
  }
  return value;
};

const fingerprintFromStableStat = (bytes, info) => Object.freeze({
  version: 1,
  sha256: sha256Hex(bytes),
  byteLength: bytes.length,
  mtimeNs: String(info.mtimeNs),
  ctimeNs: String(info.ctimeNs),
  device: String(info.dev),
  inode: String(info.ino)
});

const stableFileStat = (before, after) => ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].every(
  (key) => before[key] === after[key]
);

const readBoundedHandle = async (handle, maximumBytes) => {
  const chunks = [];
  let total = 0;
  while (true) {
    const allowed = Math.min(64 * 1024, maximumBytes + 1 - total);
    if (allowed <= 0) {
      failManagedWorkspace('MANAGED_SOURCE_TOO_LARGE', '源图或参考图超过暂存大小上限', {
        scope: 'claim',
        state: 'integrity_blocked'
      });
    }
    const chunk = Buffer.allocUnsafe(allowed);
    const { bytesRead } = await handle.read(chunk, 0, allowed, null);
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > maximumBytes) {
      failManagedWorkspace('MANAGED_SOURCE_TOO_LARGE', '源图或参考图超过暂存大小上限', {
        scope: 'claim',
        state: 'integrity_blocked'
      });
    }
    chunks.push(chunk.subarray(0, bytesRead));
  }
  return Buffer.concat(chunks, total);
};

const validateSnapshot = (snapshot, label) => {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)
    || !Buffer.isBuffer(snapshot.bytes)) {
    failManagedWorkspace('INVALID_SOURCE_SNAPSHOT', `${label} 返回了无效快照`, {
      scope: 'claim',
      state: 'integrity_blocked'
    });
  }
  validateSourceFingerprint(snapshot.fingerprint, `${label}.fingerprint`);
  if (snapshot.bytes.length !== snapshot.fingerprint.byteLength
    || sha256Hex(snapshot.bytes) !== snapshot.fingerprint.sha256) {
    failManagedWorkspace('INVALID_SOURCE_SNAPSHOT', `${label} 的内容与指纹不一致`, {
      scope: 'claim',
      state: 'integrity_blocked'
    });
  }
  return snapshot;
};

const validateClaimIdentity = (value, expected) => {
  assertExactObjectKeys(value, [
    'version', 'projectId', 'lane', 'executionId', 'claimId'
  ], 'MANAGED_CLAIM_IDENTITY_MISMATCH', 'claim 暂存身份文件结构不一致');
  if (value.version !== 1
    || value.projectId !== expected.projectId
    || value.lane !== expected.lane
    || value.executionId !== expected.executionId
    || value.claimId !== expected.claimId) {
    failManagedWorkspace('MANAGED_CLAIM_IDENTITY_MISMATCH', 'claim 暂存身份与路径不一致');
  }
  return value;
};

const validateInputReceipt = (value, expected) => {
  assertExactObjectKeys(value, [
    'version', 'projectId', 'lane', 'executionId', 'claimId', 'inputId', 'inputRole',
    'sourceFingerprint', 'destination', 'copiedAt'
  ], 'MANAGED_INPUT_RECEIPT_MISMATCH', '暂存输入 receipt 结构不一致', {
    scope: 'claim',
    state: 'integrity_blocked'
  });
  assertExactObjectKeys(value.destination, [
    'relativePath', 'sha256', 'byteLength'
  ], 'MANAGED_INPUT_RECEIPT_MISMATCH', '暂存输入目标 receipt 结构不一致', {
    scope: 'claim',
    state: 'integrity_blocked'
  });
  validateSourceFingerprint(value.sourceFingerprint);
  if (value.version !== 1
    || value.projectId !== expected.projectId
    || value.lane !== expected.lane
    || value.executionId !== expected.executionId
    || value.claimId !== expected.claimId
    || value.inputId !== expected.inputId
    || value.inputRole !== expected.inputRole
    || value.destination.relativePath !== expected.relativePath
    || value.destination.sha256 !== value.sourceFingerprint.sha256
    || value.destination.byteLength !== value.sourceFingerprint.byteLength
    || typeof value.destination.sha256 !== 'string'
    || !/^[a-f0-9]{64}$/u.test(value.destination.sha256)
    || !Number.isSafeInteger(value.destination.byteLength)
    || value.destination.byteLength < 0
    || typeof value.copiedAt !== 'string'
    || !Number.isFinite(Date.parse(value.copiedAt))) {
    failManagedWorkspace('MANAGED_INPUT_RECEIPT_MISMATCH', '暂存输入 receipt 身份或字段不一致', {
      scope: 'claim',
      state: 'integrity_blocked'
    });
  }
  return value;
};

const validateCleanupCandidate = (candidate) => {
  assertExactObjectKeys(candidate, [
    'version', 'projectId', 'lane', 'executionId', 'claimId', 'evidenceState', 'discardedAt'
  ], 'INVALID_MANAGED_RETENTION_CANDIDATE', '暂存保留候选结构无效');
  const identity = {
    projectId: validateManagedProjectId(candidate.projectId),
    lane: validateManagedLane(candidate.lane),
    executionId: validateManagedExecutionId(candidate.executionId),
    claimId: validateManagedClaimId(candidate.claimId)
  };
  if (candidate.version !== 1
    || !(candidate.evidenceState === 'discarded'
      || PROTECTED_EVIDENCE_STATES.has(candidate.evidenceState))) {
    failManagedWorkspace('INVALID_MANAGED_RETENTION_CANDIDATE', '暂存保留候选状态无效');
  }
  if (candidate.evidenceState === 'discarded') {
    dateIso(candidate.discardedAt, 'discardedAt');
  } else if (candidate.discardedAt !== null) {
    failManagedWorkspace(
      'INVALID_MANAGED_RETENTION_CANDIDATE',
      '未解决的受保护证据不能设置 discardedAt'
    );
  }
  return Object.freeze({
    version: 1,
    ...identity,
    evidenceState: candidate.evidenceState,
    discardedAt: candidate.discardedAt
  });
};

const validateRetirementAuthorization = (value, candidate, currentTime) => {
  assertExactObjectKeys(value, [
    'version', 'authorizationType', 'decision', 'projectId', 'lane', 'executionId',
    'claimId', 'discardedAt', 'retirementId', 'retiredAt'
  ], 'INVALID_MANAGED_RETIREMENT_AUTHORIZATION', '原子引用退休授权结构无效');
  const identityMatches = value.projectId === candidate.projectId
    && value.lane === candidate.lane
    && value.executionId === candidate.executionId
    && value.claimId === candidate.claimId
    && value.discardedAt === candidate.discardedAt;
  if (value.version !== 1
    || value.authorizationType !== 'atomic-reference-retirement'
    || !identityMatches
    || !['referenced', 'retired_unreferenced'].includes(value.decision)) {
    failManagedWorkspace(
      'INVALID_MANAGED_RETIREMENT_AUTHORIZATION',
      '原子引用退休授权与待清理 claim 身份不一致'
    );
  }
  if (value.decision === 'referenced') {
    if (value.retirementId !== null || value.retiredAt !== null) {
      failManagedWorkspace(
        'INVALID_MANAGED_RETIREMENT_AUTHORIZATION',
        '仍被引用的 claim 不能携带退休凭证'
      );
    }
    return Object.freeze({ ...value });
  }
  if (typeof value.retirementId !== 'string'
    || !/^[a-z0-9][a-z0-9-]{7,127}$/u.test(value.retirementId)) {
    failManagedWorkspace(
      'INVALID_MANAGED_RETIREMENT_AUTHORIZATION',
      '退休授权缺少安全且不可变的 retirementId'
    );
  }
  try {
    dateIso(value.retiredAt, 'retiredAt');
  } catch (error) {
    if (error instanceof ManagedCodexWorkspaceError) {
      failManagedWorkspace(
        'INVALID_MANAGED_RETIREMENT_AUTHORIZATION',
        '退休授权的 retiredAt 无效',
        { cause: error }
      );
    }
    throw error;
  }
  const retiredAt = Date.parse(value.retiredAt);
  if (retiredAt < Date.parse(candidate.discardedAt) || retiredAt > currentTime) {
    failManagedWorkspace(
      'INVALID_MANAGED_RETIREMENT_AUTHORIZATION',
      '退休授权时间不在允许范围内'
    );
  }
  return Object.freeze({ ...value });
};

const cleanupQuarantineBasename = (authorization) => {
  const binding = Object.freeze({
    version: authorization.version,
    authorizationType: authorization.authorizationType,
    decision: authorization.decision,
    projectId: authorization.projectId,
    lane: authorization.lane,
    executionId: authorization.executionId,
    claimId: authorization.claimId,
    discardedAt: authorization.discardedAt,
    retirementId: authorization.retirementId,
    retiredAt: authorization.retiredAt
  });
  return `.ka-cleanup-v1-${sha256Hex(Buffer.from(exactJson(binding), 'utf8'))}`;
};

export const createManagedCodexWorkspace = ({
  applicationStateRoot,
  fileSystem: fileSystemOverrides = undefined,
  isReparsePoint = () => false,
  createToken = () => randomUUID(),
  now = () => new Date(),
  maxSourceBytes = DEFAULT_MAX_SOURCE_BYTES,
  captureSourceSnapshot = null,
  cleanupLimits = undefined
}) => {
  const stateRoot = validateCanonicalApplicationStateRoot(applicationStateRoot);
  if (fileSystemOverrides !== undefined
    && (!fileSystemOverrides || typeof fileSystemOverrides !== 'object')) {
    throw new TypeError('managed workspace fileSystem must be an object');
  }
  const fileSystem = Object.freeze({
    ...defaultManagedWorkspaceFileSystem,
    ...(fileSystemOverrides ?? {})
  });
  if (![
    'chmod', 'link', 'lstat', 'mkdir', 'open', 'readFile', 'readdir', 'realpath', 'rename', 'rm'
  ].every((key) => typeof fileSystem[key] === 'function')) {
    throw new TypeError('managed workspace fileSystem methods are invalid');
  }
  if (typeof createToken !== 'function' || typeof now !== 'function'
    || typeof isReparsePoint !== 'function'
    || !(captureSourceSnapshot === null || typeof captureSourceSnapshot === 'function')
    || !Number.isSafeInteger(maxSourceBytes)
    || maxSourceBytes <= 0
    || maxSourceBytes > MAX_CONFIGURED_SOURCE_BYTES) {
    throw new TypeError('managed workspace dependencies or limits are invalid');
  }
  const pathSafety = createManagedPathSafety({ fileSystem, isReparsePoint });
  const workspaceRoot = join(stateRoot, MANAGED_CODEX_WORKSPACE_BASENAME);
  const projectsRoot = join(workspaceRoot, 'projects');
  let prepareFlight = null;

  const writeImmutableBytes = async (target, bytes, expectedSha256, label) => {
    const enforceReadOnly = async () => {
      try {
        await fileSystem.chmod(target, 0o444);
      } catch (error) {
        if (['ENOSYS', 'EINVAL'].includes(error?.code)) return;
        if (error?.code === 'EPERM') {
          try {
            const current = await fileSystem.lstat(target);
            if (!current.isSymbolicLink()
              && current.isFile()
              && Number.isInteger(current.mode)
              && (current.mode & 0o222) === 0) {
              return;
            }
          } catch {
            // Preserve the original chmod failure below.
          }
        }
        mapIoError(error, `设置${label}只读属性`);
      }
    };
    const verifyInstalled = async () => {
      await pathSafety.assertExistingSafeChain(target, label, { finalKind: 'file' });
      let actual;
      try {
        actual = await fileSystem.readFile(target);
      } catch (error) {
        mapIoError(error, `读取${label}`);
      }
      if (!actual.equals(bytes) || sha256Hex(actual) !== expectedSha256) {
        failManagedWorkspace(
          'MANAGED_WORKSPACE_IDENTITY_MISMATCH',
          `${label} 内容或 SHA-256 与不可变合同不一致`
        );
      }
      await enforceReadOnly();
    };
    let info;
    try {
      info = await lstatOrNull(fileSystem, target);
    } catch (error) {
      mapIoError(error, `检查${label}`);
    }
    if (info) {
      await verifyInstalled();
      return;
    }
    const temporary = `${target}.tmp-${validateToken(createToken())}`;
    let handle = null;
    try {
      assertManagedPathInside(workspaceRoot, temporary, `${label}临时文件`);
      handle = await fileSystem.open(temporary, 'wx', 0o600);
      await handle.writeFile(bytes);
      await handle.sync();
      await handle.close();
      handle = null;
      const current = await lstatOrNull(fileSystem, target);
      if (current) {
        await verifyInstalled();
        return;
      }
      try {
        await fileSystem.link(temporary, target);
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
        await verifyInstalled();
        return;
      }
      await enforceReadOnly();
      await verifyInstalled();
    } catch (error) {
      mapIoError(error, `创建${label}`);
    } finally {
      await handle?.close().catch(() => {});
      await fileSystem.rm(temporary, { force: true }).catch(() => {});
    }
  };

  const verifyWritable = async () => {
    const probe = join(workspaceRoot, `.ka-write-probe-${validateToken(createToken())}`);
    let handle = null;
    try {
      handle = await fileSystem.open(probe, 'wx', 0o600);
      await handle.writeFile('1', 'utf8');
      await handle.sync();
      await handle.close();
      handle = null;
      await fileSystem.rm(probe, { force: false });
    } catch (error) {
      mapIoError(error, '验证全局托管工作区可写性');
    } finally {
      await handle?.close().catch(() => {});
      await fileSystem.rm(probe, { force: true }).catch(() => {});
    }
  };

  const prepareInternal = async () => {
    await pathSafety.ensureSafeDirectory(stateRoot, 'LocalAppData 应用状态目录');
    await pathSafety.ensureSafeDirectory(workspaceRoot, '全局 Codex 托管工作区');
    await writeImmutableBytes(
      join(workspaceRoot, MANAGED_CODEX_WORKSPACE_README_FILENAME),
      Buffer.from(MANAGED_CODEX_WORKSPACE_README, 'utf8'),
      MANAGED_CODEX_WORKSPACE_README_SHA256,
      '托管工作区说明文件'
    );
    await writeImmutableBytes(
      join(workspaceRoot, MANAGED_CODEX_WORKSPACE_IDENTITY_FILENAME),
      Buffer.from(MANAGED_CODEX_WORKSPACE_IDENTITY_JSON, 'utf8'),
      MANAGED_CODEX_WORKSPACE_IDENTITY_SHA256,
      '托管工作区身份文件'
    );
    await pathSafety.ensureSafeDirectory(projectsRoot, '托管项目暂存根');
    await verifyWritable();
    return Object.freeze({
      version: 1,
      workspaceRoot,
      projectsRoot,
      readmePath: join(workspaceRoot, MANAGED_CODEX_WORKSPACE_README_FILENAME),
      identityPath: join(workspaceRoot, MANAGED_CODEX_WORKSPACE_IDENTITY_FILENAME)
    });
  };

  const prepare = () => {
    const pending = prepareFlight ?? prepareInternal().finally(() => {
      prepareFlight = null;
    });
    prepareFlight = pending;
    return pending;
  };

  const claimIdentity = (input) => Object.freeze({
    projectId: validateManagedProjectId(input?.projectId),
    lane: validateManagedLane(input?.lane),
    executionId: validateManagedExecutionId(input?.executionId),
    claimId: validateManagedClaimId(input?.claimId)
  });

  const stagingPathFor = (input) => {
    const identity = claimIdentity(input);
    const stagingPath = join(
      projectsRoot,
      identity.projectId,
      identity.lane,
      identity.executionId,
      identity.claimId
    );
    assertManagedPathInside(projectsRoot, stagingPath, 'claim 暂存目录');
    return Object.freeze({ ...identity, stagingPath });
  };

  const writeClaimIdentity = async (staging) => {
    const value = Object.freeze({
      version: 1,
      projectId: staging.projectId,
      lane: staging.lane,
      executionId: staging.executionId,
      claimId: staging.claimId
    });
    const target = join(staging.stagingPath, MANAGED_CODEX_CLAIM_IDENTITY_FILENAME);
    const expected = Buffer.from(exactJson(value), 'utf8');
    const info = await lstatOrNull(fileSystem, target);
    if (!info) {
      let handle = null;
      try {
        handle = await fileSystem.open(target, 'wx', 0o600);
        await handle.writeFile(expected);
        await handle.sync();
        await handle.close();
        handle = null;
        await fileSystem.chmod(target, 0o444).catch(() => {});
      } catch (error) {
        mapIoError(error, '创建 claim 暂存身份文件');
      } finally {
        await handle?.close().catch(() => {});
      }
    }
    await readClaimIdentityAt(staging.stagingPath, value);
  };

  const readClaimIdentityAt = async (stagingPath, expectedIdentity) => {
    const target = join(stagingPath, MANAGED_CODEX_CLAIM_IDENTITY_FILENAME);
    const expected = Buffer.from(exactJson({
      version: 1,
      projectId: expectedIdentity.projectId,
      lane: expectedIdentity.lane,
      executionId: expectedIdentity.executionId,
      claimId: expectedIdentity.claimId
    }), 'utf8');
    await pathSafety.assertExistingSafeChain(
      target,
      'claim 暂存身份文件',
      { finalKind: 'file' }
    );
    let parsed;
    try {
      const bytes = await fileSystem.readFile(target);
      if (!bytes.equals(expected)) {
        failManagedWorkspace('MANAGED_CLAIM_IDENTITY_MISMATCH', 'claim 暂存身份文件内容不一致');
      }
      parsed = JSON.parse(bytes.toString('utf8'));
    } catch (error) {
      mapIoError(error, '读取 claim 暂存身份文件');
    }
    validateClaimIdentity(parsed, expectedIdentity);
    return parsed;
  };

  const prepareClaimStaging = async (input) => {
    await prepare();
    const staging = stagingPathFor(input);
    await pathSafety.ensureSafeDirectory(staging.stagingPath, 'claim 暂存目录');
    await writeClaimIdentity(staging);
    return Object.freeze({
      version: 1,
      workspaceRoot,
      projectId: staging.projectId,
      lane: staging.lane,
      executionId: staging.executionId,
      claimId: staging.claimId,
      stagingPath: staging.stagingPath
    });
  };

  const bindSourceHandleToDeclaredPath = async (sourcePath, handleInfo, label) => {
    const handleDevice = String(handleInfo.dev);
    const handleInode = String(handleInfo.ino);
    if (handleDevice === '0' && handleInode === '0') {
      failManagedWorkspace(
        'SOURCE_FILE_IDENTITY_UNAVAILABLE',
        `${label} 无法取得稳定文件身份，拒绝复制`,
        { scope: 'claim', state: 'integrity_blocked' }
      );
    }
    const declaredChain = await pathSafety.captureStableSafeChain(
      sourcePath,
      label,
      { finalKind: 'file' }
    );
    const declaredFile = declaredChain.at(-1);
    if (declaredFile.device !== handleDevice || declaredFile.inode !== handleInode) {
      failManagedWorkspace(
        'SOURCE_PATH_IDENTITY_MISMATCH',
        `${label} 打开的文件与声明路径当前指向的文件不一致`,
        { scope: 'claim', state: 'integrity_blocked' }
      );
    }
    return declaredChain;
  };

  const captureDefaultSnapshot = async (sourcePath, maximumBytes = maxSourceBytes) => {
    if (typeof sourcePath !== 'string' || !sourcePath || sourcePath.includes('\0')
      || !isAbsolute(sourcePath)) {
      failManagedWorkspace('INVALID_MANAGED_SOURCE_PATH', '源图或参考图必须显式提供绝对路径', {
        scope: 'claim',
        state: 'integrity_blocked'
      });
    }
    const absolute = resolve(sourcePath);
    const preOpenChain = await pathSafety.captureStableSafeChain(
      absolute,
      '源图或参考图',
      { finalKind: 'file' }
    );
    let handle = null;
    try {
      const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
      handle = await fileSystem.open(absolute, flags);
      const before = await handle.stat({ bigint: true });
      if (!before.isFile() || before.isSymbolicLink?.()) {
        failManagedWorkspace('UNSAFE_MANAGED_SOURCE_FILE', '源图或参考图必须是普通文件', {
          scope: 'claim',
          state: 'integrity_blocked'
        });
      }
      if (before.size > BigInt(maximumBytes)) {
        failManagedWorkspace('MANAGED_SOURCE_TOO_LARGE', '源图或参考图超过暂存大小上限', {
          scope: 'claim',
          state: 'integrity_blocked'
        });
      }
      await pathSafety.assertStableSafeChain(preOpenChain, '源图或参考图');
      await bindSourceHandleToDeclaredPath(
        absolute,
        before,
        '源图或参考图'
      );
      const bytes = await readBoundedHandle(handle, maximumBytes);
      const after = await handle.stat({ bigint: true });
      if (!stableFileStat(before, after)) {
        failManagedWorkspace('SOURCE_CHANGED_DURING_COPY', '源图或参考图在读取期间发生变化', {
          scope: 'claim',
          state: 'integrity_blocked'
        });
      }
      await pathSafety.assertStableSafeChain(preOpenChain, '源图或参考图');
      await bindSourceHandleToDeclaredPath(absolute, after, '源图或参考图');
      return Object.freeze({ bytes, fingerprint: fingerprintFromStableStat(bytes, after) });
    } catch (error) {
      mapIoError(error, '读取源图或参考图', { scope: 'claim', state: 'integrity_blocked' });
    } finally {
      await handle?.close().catch(() => {});
    }
  };

  const snapshotSource = async (sourcePath) => validateSnapshot(
    captureSourceSnapshot
      ? await captureSourceSnapshot(sourcePath, {
        maxBytes: maxSourceBytes,
        captureDefault: captureDefaultSnapshot
      })
      : await captureDefaultSnapshot(sourcePath),
    'captureSourceSnapshot'
  );

  const writeTemporaryBytes = async (target, bytes) => {
    let handle = null;
    try {
      handle = await fileSystem.open(target, 'wx', 0o600);
      await handle.writeFile(bytes);
      await handle.sync();
      await handle.close();
      handle = null;
    } catch (error) {
      mapIoError(error, '写入暂存输入临时文件', { scope: 'claim', state: 'integrity_blocked' });
    } finally {
      await handle?.close().catch(() => {});
    }
  };

  const readExistingReceipt = async ({
    target,
    receiptPath,
    expected,
    sourcePath,
    expectedSourceFingerprint
  }) => {
    const [targetInfo, receiptInfo] = await Promise.all([
      lstatOrNull(fileSystem, target),
      lstatOrNull(fileSystem, receiptPath)
    ]);
    if (!targetInfo && !receiptInfo) return null;
    if (!targetInfo || !receiptInfo) {
      failManagedWorkspace('MANAGED_INPUT_PARTIAL_STATE', '暂存输入文件和 receipt 不完整', {
        scope: 'claim',
        state: 'integrity_blocked'
      });
    }
    await pathSafety.assertExistingSafeChain(target, '已暂存输入文件', { finalKind: 'file' });
    await pathSafety.assertExistingSafeChain(receiptPath, '已暂存输入 receipt', { finalKind: 'file' });
    let receipt;
    try {
      receipt = JSON.parse(await fileSystem.readFile(receiptPath, 'utf8'));
    } catch (error) {
      mapIoError(error, '读取已暂存输入 receipt', {
        scope: 'claim',
        state: 'integrity_blocked'
      });
    }
    validateInputReceipt(receipt, expected);
    const [destination, currentSource] = await Promise.all([
      captureDefaultSnapshot(target),
      snapshotSource(sourcePath)
    ]);
    if (destination.fingerprint.sha256 !== receipt.destination.sha256
      || destination.fingerprint.byteLength !== receipt.destination.byteLength
      || !sameSourceFingerprint(currentSource.fingerprint, receipt.sourceFingerprint)
      || (expectedSourceFingerprint
        && !sameSourceFingerprint(expectedSourceFingerprint, receipt.sourceFingerprint))) {
      failManagedWorkspace('MANAGED_INPUT_RECEIPT_MISMATCH', '已暂存输入与 receipt 或预期指纹不一致', {
        scope: 'claim',
        state: 'integrity_blocked'
      });
    }
    return Object.freeze(receipt);
  };

  const copyInput = async ({
    projectId,
    lane,
    executionId,
    claimId,
    inputId,
    inputRole,
    fileExtension,
    sourcePath,
    expectedSourceFingerprint = null
  }) => {
    const staging = await prepareClaimStaging({ projectId, lane, executionId, claimId });
    const safeInputId = validateManagedInputId(inputId);
    if (!INPUT_ROLES.has(inputRole)) {
      failManagedWorkspace('INVALID_MANAGED_INPUT_ROLE', 'inputRole 必须是 source 或 reference', {
        scope: 'claim',
        state: 'integrity_blocked'
      });
    }
    const extension = validateManagedFileExtension(fileExtension);
    if (expectedSourceFingerprint !== null) validateSourceFingerprint(expectedSourceFingerprint);
    if (typeof sourcePath !== 'string' || !sourcePath || sourcePath.includes('\0')
      || !isAbsolute(sourcePath)) {
      failManagedWorkspace('INVALID_MANAGED_SOURCE_PATH', '源图或参考图必须显式提供绝对路径', {
        scope: 'claim',
        state: 'integrity_blocked'
      });
    }
    const absoluteSource = resolve(sourcePath);
    if (isManagedPathInside(workspaceRoot, absoluteSource, { allowRoot: true })) {
      failManagedWorkspace('INVALID_MANAGED_SOURCE_PATH', '不能把托管工作区自身作为源图或参考图来源', {
        scope: 'claim',
        state: 'integrity_blocked'
      });
    }
    const inputDirectory = join(staging.stagingPath, 'inputs');
    await pathSafety.ensureSafeDirectory(inputDirectory, 'claim 输入暂存目录');
    const filename = `${inputRole}-${safeInputId}.${extension}`;
    const relativePath = `inputs/${filename}`;
    const target = join(inputDirectory, filename);
    const receiptPath = `${target}.receipt.v1.json`;
    const expected = {
      projectId: staging.projectId,
      lane: staging.lane,
      executionId: staging.executionId,
      claimId: staging.claimId,
      inputId: safeInputId,
      inputRole,
      relativePath
    };
    const existing = await readExistingReceipt({
      target,
      receiptPath,
      expected,
      sourcePath: absoluteSource,
      expectedSourceFingerprint
    });
    if (existing) {
      return Object.freeze({
        version: 1,
        stagingPath: staging.stagingPath,
        inputPath: target,
        receiptPath,
        receipt: existing
      });
    }
    const before = await snapshotSource(absoluteSource);
    if (expectedSourceFingerprint
      && !sameSourceFingerprint(before.fingerprint, expectedSourceFingerprint)) {
      failManagedWorkspace('SOURCE_FINGERPRINT_MISMATCH', '源图或参考图与预期指纹不一致', {
        scope: 'claim',
        state: 'integrity_blocked'
      });
    }
    const temporary = join(inputDirectory, `.${filename}.tmp-${validateToken(createToken())}`);
    assertManagedPathInside(staging.stagingPath, temporary, '暂存输入临时文件');
    let installed = false;
    try {
      await writeTemporaryBytes(temporary, before.bytes);
      const after = await snapshotSource(absoluteSource);
      if (!sameSourceFingerprint(before.fingerprint, after.fingerprint)) {
        failManagedWorkspace('SOURCE_CHANGED_DURING_COPY', '源图或参考图在复制期间发生变化', {
          scope: 'claim',
          state: 'integrity_blocked'
        });
      }
      const temporarySnapshot = await captureDefaultSnapshot(temporary);
      if (temporarySnapshot.fingerprint.sha256 !== before.fingerprint.sha256
        || temporarySnapshot.fingerprint.byteLength !== before.fingerprint.byteLength) {
        failManagedWorkspace('MANAGED_DESTINATION_HASH_MISMATCH', '暂存目标 SHA-256 校验失败', {
          scope: 'claim',
          state: 'integrity_blocked'
        });
      }
      if (await lstatOrNull(fileSystem, target)) {
        failManagedWorkspace('MANAGED_INPUT_ALREADY_EXISTS', '暂存输入目标在安装前已存在', {
          scope: 'claim',
          state: 'integrity_blocked'
        });
      }
      await fileSystem.link(temporary, target);
      installed = true;
      await fileSystem.chmod(target, 0o444).catch(() => {});
      const destination = await captureDefaultSnapshot(target);
      if (destination.fingerprint.sha256 !== before.fingerprint.sha256
        || destination.fingerprint.byteLength !== before.fingerprint.byteLength) {
        failManagedWorkspace('MANAGED_DESTINATION_HASH_MISMATCH', '安装后的暂存目标 SHA-256 校验失败', {
          scope: 'claim',
          state: 'integrity_blocked'
        });
      }
      const receipt = Object.freeze({
        version: 1,
        projectId: staging.projectId,
        lane: staging.lane,
        executionId: staging.executionId,
        claimId: staging.claimId,
        inputId: safeInputId,
        inputRole,
        sourceFingerprint: before.fingerprint,
        destination: Object.freeze({
          relativePath,
          sha256: destination.fingerprint.sha256,
          byteLength: destination.fingerprint.byteLength
        }),
        copiedAt: validateNow(now).toISOString()
      });
      const receiptBytes = Buffer.from(exactJson(receipt), 'utf8');
      const receiptTemporary = `${receiptPath}.tmp-${validateToken(createToken())}`;
      try {
        await writeTemporaryBytes(receiptTemporary, receiptBytes);
        await fileSystem.link(receiptTemporary, receiptPath);
      } finally {
        await fileSystem.rm(receiptTemporary, { force: true }).catch(() => {});
      }
      await fileSystem.chmod(receiptPath, 0o444).catch(() => {});
      validateInputReceipt(receipt, expected);
      return Object.freeze({
        version: 1,
        stagingPath: staging.stagingPath,
        inputPath: target,
        receiptPath,
        receipt
      });
    } catch (error) {
      if (installed) {
        await fileSystem.rm(target, { force: true }).catch(() => {});
        await fileSystem.rm(receiptPath, { force: true }).catch(() => {});
      }
      throw error;
    } finally {
      await fileSystem.rm(temporary, { force: true }).catch(() => {});
    }
  };

  const cleanupDiscardedDiagnostics = async ({ candidates, retireIfUnreferenced }) => {
    await prepare();
    if (!Array.isArray(candidates) || candidates.length > MAX_CLEANUP_CANDIDATES
      || typeof retireIfUnreferenced !== 'function') {
      throw new TypeError('managed workspace cleanup input is invalid');
    }
    const removed = [];
    const skipped = [];
    for (const rawCandidate of candidates) {
      const candidate = validateCleanupCandidate(rawCandidate);
      const resultIdentity = Object.freeze({
        projectId: candidate.projectId,
        lane: candidate.lane,
        executionId: candidate.executionId,
        claimId: candidate.claimId
      });
      if (candidate.evidenceState !== 'discarded') {
        skipped.push(Object.freeze({ ...resultIdentity, reason: 'protected' }));
        continue;
      }
      const retentionCheckTime = validateNow(now).getTime();
      const discardedAt = Date.parse(candidate.discardedAt);
      if (retentionCheckTime - discardedAt < MANAGED_CODEX_RETENTION_MS) {
        skipped.push(Object.freeze({ ...resultIdentity, reason: 'retention_period' }));
        continue;
      }
      const rawAuthorization = await retireIfUnreferenced(candidate);
      const authorization = validateRetirementAuthorization(
        rawAuthorization,
        candidate,
        validateNow(now).getTime()
      );
      if (authorization.decision === 'referenced') {
        skipped.push(Object.freeze({ ...resultIdentity, reason: 'referenced' }));
        continue;
      }
      const staging = stagingPathFor(candidate);
      const removedNow = await pathSafety.removeExactBoundedTree(
        workspaceRoot,
        staging.stagingPath,
        {
          limits: cleanupLimits,
          quarantinePath: join(
            workspaceRoot,
            cleanupQuarantineBasename(authorization)
          ),
          validateIdentity: (candidatePath) => readClaimIdentityAt(candidatePath, candidate)
        }
      );
      if (removedNow) {
        removed.push(Object.freeze({
          ...resultIdentity,
          retirementId: authorization.retirementId,
          retiredAt: authorization.retiredAt
        }));
      } else {
        skipped.push(Object.freeze({
          ...resultIdentity,
          reason: 'missing',
          retirementId: authorization.retirementId,
          retiredAt: authorization.retiredAt
        }));
      }
    }
    return Object.freeze({
      version: 1,
      removed: Object.freeze(removed),
      skipped: Object.freeze(skipped)
    });
  };

  return Object.freeze({
    version: 1,
    workspaceRoot,
    prepare,
    stagingPathFor,
    prepareClaimStaging,
    captureSourceFingerprint: async (sourcePath) => (await snapshotSource(sourcePath)).fingerprint,
    copyInput,
    cleanupDiscardedDiagnostics
  });
};
