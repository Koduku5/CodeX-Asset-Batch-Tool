import { basename, extname, join } from 'node:path';
import { mkdtemp, lstat, open, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';

import {
  recoverPendingTransaction,
  withRecoveredPipelineTransactionSnapshot,
  transactionalCommitJson
} from '../../engine/scripts/lib/pipeline-runtime/transaction-protocol.mjs';
import {
  parseExternalAssetWorkbook
} from '../../engine/scripts/lib/workbook/external-asset-registration.mjs';
import {
  normalizeExternalRegistrationToFormalAssets
} from '../../engine/scripts/lib/formal-assets-contract.mjs';
import { resolveProjectScreenplayRoot } from './project-storage/layout.mjs';
import { screenplayStoragePaths } from '../../engine/scripts/lib/project-storage-layout.mjs';
import { assertGalleryEmptyForExternalAssetImport } from './external-asset-gallery-admission.mjs';
import { readIdentityJson, createAssetIdentityOperations } from './asset-identity-storage.mjs';
import { assertProductionPublicationReady } from '../../engine/scripts/lib/production-publication-guard.mjs';
import { invalidateProductionWorkbenchStatus } from './production-workbench-status.mjs';
import { withIdentityReviewOwner } from './screenplay-pipeline/merge-lock-execution.mjs';
import { buildImportedIdentity, validateIdentityLedger } from './asset-identity-ledger.mjs';
import {
  createProjectPathAuthority,
  ProjectPathAuthorityError
} from './project-storage/path-authority.mjs';

export const MAX_EXTERNAL_ASSET_WORKBOOK_BYTES = 50 * 1024 * 1024;
const MAX_EXTERNAL_ASSET_STATE_BYTES = 128 * 1024 * 1024;
const PROJECT_ID = /^(?=.{1,64}$)[A-Za-z0-9](?:[A-Za-z0-9_-]*[A-Za-z0-9])?$/u;

export class ExternalAssetRegistrationServiceError extends Error {
  constructor(code, message, { status = 400, details = null, cause = null } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'ExternalAssetRegistrationServiceError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

const fail = (code, message, options) => {
  throw new ExternalAssetRegistrationServiceError(code, message, options);
};

const sha256 = (value) => createHash('sha256').update(value).digest('hex');

const assertProjectId = (value) => {
  if (typeof value !== 'string' || !PROJECT_ID.test(value)) fail('INVALID_PROJECT_ID', '项目编号格式无效');
  return value;
};

const safeWorkbookFilename = (value) => {
  if (typeof value !== 'string' || !value || value.length > 180 || basename(value) !== value
    || /[\\/\u0000-\u001f\u007f]/u.test(value)) {
    fail('INVALID_WORKBOOK_FILENAME', '资产表文件名无效');
  }
  const filename = value.normalize('NFC').trim();
  if (!filename || extname(filename).toLowerCase() !== '.xlsx') {
    fail('UNSUPPORTED_WORKBOOK_TYPE', '只支持 XLSX 格式的资产表');
  }
  return filename;
};

const projectPathAuthority = async (resolution) => {
  try {
    return await createProjectPathAuthority(resolution);
  } catch (error) {
    if (!(error instanceof ProjectPathAuthorityError)) throw error;
    const unsafe = error.code === 'PROJECT_ROOT_UNSAFE' || error.code === 'PROJECT_ROOT_CHANGED';
    fail(
      unsafe ? 'PROJECT_ROOT_UNSAFE' : 'PROJECT_ROOT_UNAVAILABLE',
      unsafe ? '项目运行目录不安全' : '项目运行目录不可用',
      { status: unsafe ? 409 : 503, cause: error }
    );
  }
};

const canonicalProjectRoot = async (resolution) => (
  (await projectPathAuthority(resolution)).projectRoot
);

const writeUpload = async (stream, target) => {
  if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') {
    fail('INVALID_WORKBOOK_UPLOAD', '资产表上传内容无效');
  }
  const handle = await open(target, 'wx', 0o600);
  let size = 0;
  try {
    for await (const raw of stream) {
      const chunk = typeof raw === 'string'
        ? Buffer.from(raw)
        : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
      size += chunk.byteLength;
      if (size > MAX_EXTERNAL_ASSET_WORKBOOK_BYTES) {
        fail('EXTERNAL_ASSET_WORKBOOK_TOO_LARGE', '资产表不能超过 50 MiB', { status: 413 });
      }
      await handle.write(chunk);
    }
    await handle.sync();
  } finally {
    await handle.close().catch(() => {});
  }
  if (!size) fail('EMPTY_EXTERNAL_ASSET_WORKBOOK', '资产表不能为空');
  return size;
};

const readProjectJsonSnapshot = async ({
  projectPaths,
  target,
  errors,
  maxBytes = MAX_EXTERNAL_ASSET_STATE_BYTES
}) => {
  let info;
  let safeTarget;
  try {
    safeTarget = await projectPaths.existingFile(target);
    info = await lstat(safeTarget);
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return Object.freeze({ value: null, exists: false, sha256: null });
    }
    if (error instanceof ProjectPathAuthorityError && error.code === 'PROJECT_PATH_MISSING') {
      return Object.freeze({ value: null, exists: false, sha256: null });
    }
    if (error instanceof ProjectPathAuthorityError
      && ['PROJECT_PATH_UNSAFE', 'PROJECT_PATH_CHANGED', 'PROJECT_ROOT_CHANGED'].includes(error.code)) {
      fail(errors.unsafe.code, errors.unsafe.message, { status: 409, cause: error });
    }
    fail(errors.unavailable.code, errors.unavailable.message, { status: 503, cause: error });
  }
  if (!info.isFile() || info.isSymbolicLink() || info.size < 1) {
    fail(errors.unsafe.code, errors.unsafe.message, { status: 409 });
  }
  if (info.size > maxBytes) {
    fail(errors.tooLarge.code, errors.tooLarge.message, { status: 409 });
  }
  const raw = await readFile(safeTarget);
  try {
    return Object.freeze({
      value: JSON.parse(raw.toString('utf8')),
      exists: true,
      sha256: sha256(raw)
    });
  } catch (cause) {
    fail(errors.invalid.code, errors.invalid.message, { status: 409, cause });
  }
};

const readExistingFormalAssets = (projectPaths, target) => readProjectJsonSnapshot({
  projectPaths,
  target,
  errors: {
    unavailable: { code: 'FORMAL_ASSETS_STATE_UNAVAILABLE', message: '当前正式资产暂时无法读取' },
    unsafe: { code: 'FORMAL_ASSETS_STATE_UNSAFE', message: '当前正式资产不是安全的项目文件' },
    tooLarge: { code: 'FORMAL_ASSETS_STATE_TOO_LARGE', message: '当前正式资产超过安全容量限制' },
    invalid: { code: 'FORMAL_ASSETS_STATE_INVALID', message: '当前正式资产不是有效 JSON' }
  }
});

const publicRegistration = (registration) => Object.freeze({
  filename: registration.filename,
  sha256: registration.sha256,
  registeredAt: registration.registeredAt,
  assetCount: registration.assetCount
});

const storedRegistrationFor = (registration) => Object.freeze({
  version: registration.version,
  source: registration.source,
  filename: registration.filename,
  sha256: registration.sha256,
  registeredAt: registration.registeredAt,
  assetCount: registration.assetCount
});

const validStoredRegistration = (value) => value !== null
  && typeof value === 'object'
  && !Array.isArray(value)
  && Object.keys(value).sort().join('\0') === [
    'assetCount', 'filename', 'registeredAt', 'sha256', 'source', 'version'
  ].join('\0')
  && value.version === 1
  && value.source === 'external-workbook'
  && typeof value.filename === 'string'
  && Boolean(value.filename.trim())
  && /^[a-f0-9]{64}$/u.test(value.sha256 ?? '')
  && Number.isFinite(Date.parse(value.registeredAt ?? ''))
  && Number.isInteger(value.assetCount)
  && value.assetCount >= 1
  && value.assetCount <= 50_000;

const transactionFailure = (phase, error) => {
  const conflict = error?.code === 'PIPELINE_TRANSACTION_PROTOCOL';
  fail(
    phase === 'recovery'
      ? 'ASSET_REGISTRATION_TRANSACTION_RECOVERY_FAILED'
      : 'ASSET_REGISTRATION_TRANSACTION_FAILED',
    phase === 'recovery'
      ? '上次资产注册事务尚未安全恢复，暂时无法继续注册'
      : '资产注册事务未能安全完成，原配置已保护',
    { status: conflict ? 409 : 503, cause: error }
  );
};

const parseUploadedWorkbook = async ({ parseWorkbook, filePath, filename, registeredAt }) => {
  try {
    return await parseWorkbook({ filePath, filename, registeredAt });
  } catch (error) {
    if (error?.code === 'EXTERNAL_ASSET_WORKBOOK_INVALID') {
      fail(error.code, error.message, { status: error.status ?? 422, details: error.errors, cause: error });
    }
    if (error?.code === 'ARTIFACT_TOOL_UNAVAILABLE') {
      fail(
        'EXTERNAL_ASSET_RUNTIME_UNAVAILABLE',
        '外部资产表解析组件不可用，请修复或更新应用后重试',
        { status: 503, cause: error }
      );
    }
    throw error;
  }
};

/**
 * Receives the workbook selected by the user, validates it, then atomically
 * installs the one current formal-asset document and the external-route marker.
 * Queue construction and Prompt configuration are separate user actions.
 */
export const createExternalAssetRegistrationService = ({
  resolveProjectRoot,
  materializeProjectRuntime,
  now = () => new Date(),
  parseWorkbook = parseExternalAssetWorkbook,
  transactionalCommit = transactionalCommitJson,
  recoverTransaction = recoverPendingTransaction,
  assertGalleryEmpty = assertGalleryEmptyForExternalAssetImport
} = {}) => {
  if (typeof resolveProjectRoot !== 'function' || typeof materializeProjectRuntime !== 'function') {
    throw new TypeError('resolveProjectRoot and materializeProjectRuntime are required');
  }
  if (typeof now !== 'function') throw new TypeError('now must be a function');
  if (typeof parseWorkbook !== 'function'
    || typeof transactionalCommit !== 'function'
    || typeof recoverTransaction !== 'function'
    || typeof assertGalleryEmpty !== 'function') {
    throw new TypeError('parseWorkbook, transactionalCommit, recoverTransaction, and assertGalleryEmpty must be functions');
  }

  const registerWorkbook = async ({ projectId, filename, stream }) => {
    const id = assertProjectId(projectId);
    const safeFilename = safeWorkbookFilename(filename);
    const timestamp = now();
    if (!(timestamp instanceof Date) || !Number.isFinite(timestamp.getTime())) {
      throw new TypeError('now must return a valid Date');
    }
    const projectPaths = await projectPathAuthority(await resolveProjectRoot(id));
    const projectRoot = projectPaths.projectRoot;
    await assertProductionPublicationReady(projectRoot);
    await materializeProjectRuntime({ projectId: id, projectRoot });
    const cacheRoot = await resolveProjectScreenplayRoot(projectRoot);
    const storage = screenplayStoragePaths(cacheRoot);
    const tempDirectory = await mkdtemp(join(tmpdir(), 'ka-external-assets-'));
    const tempWorkbook = join(tempDirectory, 'workbook.xlsx');
    try {
      await writeUpload(stream, tempWorkbook);
      const registration = await parseUploadedWorkbook({
        parseWorkbook,
        filePath: tempWorkbook,
        filename: safeFilename,
        registeredAt: timestamp.toISOString()
      });
      try {
        await recoverTransaction(cacheRoot);
      } catch (error) {
        transactionFailure('recovery', error);
      }
      await assertGalleryEmpty({ projectRoot, fail });
      const [previousFormalAssets, previousRegistration, previousIdentity] = await withRecoveredPipelineTransactionSnapshot(cacheRoot, () => Promise.all([
        readExistingFormalAssets(projectPaths, storage.formalAssets),
        readProjectJsonSnapshot({
          projectPaths,
          target: storage.externalAssetRegistration,
          errors: {
            unavailable: { code: 'EXTERNAL_ASSET_ROUTE_UNAVAILABLE', message: '外部资产路线暂时无法读取' },
            unsafe: { code: 'EXTERNAL_ASSET_ROUTE_INVALID', message: '外部资产路线文件不安全' },
            tooLarge: { code: 'EXTERNAL_ASSET_ROUTE_INVALID', message: '外部资产路线文件过大' },
            invalid: { code: 'EXTERNAL_ASSET_ROUTE_INVALID', message: '外部资产路线文件无效' }
          }
        }),
        readIdentityJson(projectRoot, storage.externalAssetIdentity)
      ]));
      if (previousIdentity.exists) validateIdentityLedger(previousIdentity.value, {
        projectId: id, formal: previousFormalAssets.value, registration: previousRegistration.value
      });
      if (previousFormalAssets.exists && !previousRegistration.exists) {
        fail(
          'EXTERNAL_ASSET_ROUTE_MISMATCH',
          '内部剧本项目不能切换为外部资产表；请新建项目',
          { status: 409 }
        );
      }
      if (previousRegistration.exists) {
        if (!validStoredRegistration(previousRegistration.value)) {
          fail('EXTERNAL_ASSET_ROUTE_INVALID', '外部资产路线元数据无效', {
            status: 409
          });
        }
      }
      let formalAssets;
      try {
        formalAssets = normalizeExternalRegistrationToFormalAssets(registration);
      } catch (cause) {
        fail('EXTERNAL_ASSET_WORKBOOK_INVALID', '外部资产字段无法规范化为当前正式资产', {
          status: 422,
          cause
        });
      }
      const storedRegistration = storedRegistrationFor(registration);
      const identity = buildImportedIdentity({ projectId: id, registration, formal: formalAssets, previous: previousIdentity.value });
      validateIdentityLedger(identity, { projectId: id, formal: formalAssets, registration: storedRegistration });
      await invalidateProductionWorkbenchStatus(projectRoot);
      await withIdentityReviewOwner(projectRoot, `external-import:${registration.sha256}`, async () => {
        await assertProductionPublicationReady(projectRoot);
        try {
          await transactionalCommit(cacheRoot, 'external_asset_registration', new Map(), {
            operations: [
              {
                action: 'write-json',
                target: storage.formalAssets,
                value: formalAssets,
                expectedBeforeExists: previousFormalAssets.exists,
                expectedBeforeSha256: previousFormalAssets.sha256
              },
              {
                action: 'write-json',
                target: storage.externalAssetRegistration,
                value: storedRegistration,
                expectedBeforeExists: previousRegistration.exists,
                expectedBeforeSha256: previousRegistration.sha256
              },
              {
                action: 'write-json', target: storage.externalAssetIdentity, value: identity,
                expectedBeforeExists: previousIdentity.exists, expectedBeforeSha256: previousIdentity.sha256
              }
            ]
          });
        } catch (error) {
          transactionFailure('commit', error);
        }
      });
      return Object.freeze({
        projectId: id,
        registration: publicRegistration(registration)
      });
    } finally {
      await rm(tempDirectory, { recursive: true, force: true }).catch(() => {});
    }
  };

  return Object.freeze({ registerWorkbook, ...createAssetIdentityOperations({
    resolveRoot: async (projectId) => canonicalProjectRoot(await resolveProjectRoot(assertProjectId(projectId)))
  }) });
};
