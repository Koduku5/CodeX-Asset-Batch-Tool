import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { mkdtemp, lstat, open, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';

import {
  recoverPendingTransaction,
  transactionalCommitJson
} from '../../engine/scripts/lib/pipeline-runtime/transaction-protocol.mjs';
import { parseExternalAssetWorkbook } from '../../engine/scripts/lib/workbook/external-asset-registration.mjs';
import { resolveProjectScreenplayRoot } from './project-storage/layout.mjs';
import { screenplayStoragePaths } from '../../engine/scripts/lib/project-storage-layout.mjs';
import { externalAssetRegistrationBinding } from '../../engine/scripts/lib/image_queue_asset_source.mjs';
import { MAX_IMAGE_QUEUE_BYTES } from '../../engine/scripts/lib/image_queue_limits.mjs';
import { EXTERNAL_ASSET_SHEET_ORDER } from '../../engine/scripts/lib/workbook/external-asset-registration.mjs';
import { FormalAssetCatalog, FormalAssetCatalogError } from './formal-asset-catalog.mjs';
import { assetsSha256 } from './formal-asset-catalog-contracts.mjs';

export const MAX_EXTERNAL_ASSET_WORKBOOK_BYTES = 50 * 1024 * 1024;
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

const isInside = (root, target) => {
  const offset = relative(root, target);
  return offset === '' || (offset !== '..' && !offset.startsWith(`..${sep}`) && !isAbsolute(offset));
};

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const serializedJsonSha256 = (value) => sha256(Buffer.from(`${JSON.stringify(value, null, 2)}\n`));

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

const canonicalProjectRoot = async (value) => {
  const candidate = typeof value === 'string' ? value : value?.rootPath;
  if (typeof candidate !== 'string' || !isAbsolute(candidate)) {
    fail('PROJECT_ROOT_UNAVAILABLE', '项目运行目录不可用', { status: 503 });
  }
  try {
    const [info, root] = await Promise.all([lstat(candidate), realpath(candidate)]);
    if (!info.isDirectory() || info.isSymbolicLink()) {
      fail('PROJECT_ROOT_UNSAFE', '项目运行目录不安全', { status: 409 });
    }
    return root;
  } catch (error) {
    if (error instanceof ExternalAssetRegistrationServiceError) throw error;
    fail('PROJECT_ROOT_UNAVAILABLE', '项目运行目录不可用', { status: 503, cause: error });
  }
};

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

const readExistingQueue = async (projectRoot, queuePath) => {
  let info;
  let canonical;
  try {
    [info, canonical] = await Promise.all([lstat(queuePath), realpath(queuePath)]);
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return Object.freeze({ value: null, exists: false, sha256: null });
    }
    fail('QUEUE_STATE_UNAVAILABLE', '现有出图队列暂时无法读取', { status: 503, cause: error });
  }
  if (info.isFile() && !info.isSymbolicLink() && info.size > MAX_IMAGE_QUEUE_BYTES && isInside(projectRoot, canonical)) {
    fail('QUEUE_STATE_TOO_LARGE', '现有出图队列超过 64 MiB 安全上限，请先归档或重建队列', { status: 409 });
  }
  if (!info.isFile() || info.isSymbolicLink() || info.size <= 0 || !isInside(projectRoot, canonical)) {
    fail('QUEUE_STATE_UNSAFE', '现有出图队列不是安全的项目文件', { status: 409 });
  }
  let parsed;
  let raw;
  try {
    raw = await readFile(canonical);
    parsed = JSON.parse(raw.toString('utf8'));
  } catch (cause) {
    fail('QUEUE_STATE_INVALID', '现有出图队列不是有效 JSON，已停止注册以保护原队列', { status: 409, cause });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
    || ![4, 5].includes(parsed.version) || !Array.isArray(parsed.items)) {
    fail('QUEUE_STATE_INVALID', '现有出图队列结构无效，已停止注册以保护原队列', { status: 409 });
  }
  return Object.freeze({ value: parsed, exists: true, sha256: sha256(raw) });
};

const readCompatibilitySnapshot = async (projectRoot, target) => {
  let info;
  let canonical;
  try {
    [info, canonical] = await Promise.all([lstat(target), realpath(target)]);
  } catch (error) {
    if (error?.code === 'ENOENT') return Object.freeze({ value: null, exists: false, sha256: null });
    fail('COMPATIBILITY_STATE_UNAVAILABLE', '兼容资产状态暂时无法读取', { status: 503, cause: error });
  }
  if (!info.isFile() || info.isSymbolicLink() || info.size < 1
    || info.size > MAX_IMAGE_QUEUE_BYTES || !isInside(projectRoot, canonical)) {
    fail('COMPATIBILITY_STATE_UNSAFE', '兼容资产状态不是安全的项目文件', { status: 409 });
  }
  const raw = await readFile(canonical);
  try {
    return Object.freeze({ value: JSON.parse(raw.toString('utf8')), exists: true, sha256: sha256(raw) });
  } catch (cause) {
    fail('COMPATIBILITY_STATE_INVALID', '兼容资产状态不是有效 JSON', { status: 409, cause });
  }
};

const pendingQueueItems = (items) => items.map((item) => {
  if (!item || typeof item !== 'object' || Array.isArray(item) || !Object.hasOwn(item, 'builtinRequest')) {
    return item;
  }
  const pendingItem = { ...item };
  delete pendingItem.builtinRequest;
  return pendingItem;
});

const publicRegistration = (registration) => Object.freeze({
  filename: registration.filename,
  sha256: registration.sha256,
  registeredAt: registration.registeredAt,
  assetCount: registration.assetCount
});

const CATEGORY_BY_SHEET = Object.freeze({
  '角色': 'characters',
  '生物': 'creatures',
  '群演': 'extras',
  '场景': 'scenes',
  '道具': 'props'
});

const externalPublicationCandidate = (registration) => {
  let sourceOrder = 0;
  const assets = EXTERNAL_ASSET_SHEET_ORDER.flatMap((sheetName) => (
    (registration.assets[sheetName] ?? []).map((record) => ({
      assetId: record.assetId,
      category: CATEGORY_BY_SHEET[sheetName],
      assetName: record.assetName,
      productionNotes: record.productionNotes,
      scriptSetting: record.scriptSetting ?? null,
      appearanceCount: record.appearanceCount ?? null,
      sourceOrder: ++sourceOrder
    }))
  ));
  return Object.freeze({ source: 'external', assets: Object.freeze(assets) });
};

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

const publicationFailure = (error) => {
  if (!(error instanceof FormalAssetCatalogError)) throw error;
  const conflict = [
    'FORMAL_ASSET_CURRENT_MISMATCH',
    'FORMAL_ASSET_OPERATION_CONFLICT'
  ].includes(error.code);
  fail(error.code, error.message, {
    status: conflict ? 409 : 503,
    cause: error
  });
};

const restoreOperation = (target, snapshot, expectedCurrent) => ({
  action: snapshot.exists ? 'write-json' : 'delete',
  target,
  ...(snapshot.exists ? { value: snapshot.value } : {}),
  expectedBeforeExists: expectedCurrent.exists,
  expectedBeforeSha256: expectedCurrent.sha256
});

/**
 * Receives an XLSX only long enough to validate it, writes the existing
 * compatibility registration projection, then publishes the same normalized
 * semantics to the authoritative FormalAssetCatalog. The queue keeps only an
 * immutable compatibility binding, and the original director workbook is never
 * retained.
 */
export const createExternalAssetRegistrationService = ({
  resolveProjectRoot,
  materializeProjectRuntime,
  now = () => new Date(),
  parseWorkbook = parseExternalAssetWorkbook,
  transactionalCommit = transactionalCommitJson,
  recoverTransaction = recoverPendingTransaction
} = {}) => {
  if (typeof resolveProjectRoot !== 'function' || typeof materializeProjectRuntime !== 'function') {
    throw new TypeError('resolveProjectRoot and materializeProjectRuntime are required');
  }
  if (typeof now !== 'function') throw new TypeError('now must be a function');
  if (typeof parseWorkbook !== 'function'
    || typeof transactionalCommit !== 'function'
    || typeof recoverTransaction !== 'function') {
    throw new TypeError('parseWorkbook, transactionalCommit, and recoverTransaction must be functions');
  }

  const registerWorkbook = async ({
    projectId,
    filename,
    stream,
    expectedCurrentRef = null,
    operationId = null
  }) => {
    const id = assertProjectId(projectId);
    const safeFilename = safeWorkbookFilename(filename);
    const timestamp = now();
    if (!(timestamp instanceof Date) || !Number.isFinite(timestamp.getTime())) {
      throw new TypeError('now must return a valid Date');
    }
    const projectRoot = await canonicalProjectRoot(await resolveProjectRoot(id));
    await materializeProjectRuntime({ projectId: id, projectRoot });
    const cacheRoot = await resolveProjectScreenplayRoot(projectRoot);
    if (!isInside(projectRoot, cacheRoot)) fail('PROJECT_ROOT_UNSAFE', '项目缓存目录不安全', { status: 409 });
    const tempDirectory = await mkdtemp(join(tmpdir(), 'ka-external-assets-'));
    const tempWorkbook = join(tempDirectory, 'workbook.xlsx');
    try {
      await writeUpload(stream, tempWorkbook);
      let registration;
      try {
        registration = await parseWorkbook({
          filePath: tempWorkbook,
          filename: safeFilename,
          registeredAt: timestamp.toISOString()
        });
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
      const storage = screenplayStoragePaths(cacheRoot);
      try {
        await recoverTransaction(cacheRoot);
      } catch (error) {
        transactionFailure('recovery', error);
      }
      const queuePath = storage.imageQueue;
      const previousQueue = await readExistingQueue(projectRoot, queuePath);
      const [previousPreset, previousRouting, previousRegistration] = await Promise.all([
        readCompatibilitySnapshot(projectRoot, storage.builtinPromptPreset),
        readCompatibilitySnapshot(projectRoot, storage.promptBranchMatches),
        readCompatibilitySnapshot(projectRoot, storage.externalAssetRegistration)
      ]);
      const nextQueue = {
        ...(previousQueue.value ?? { version: 4, items: [] }),
        version: 4,
        items: pendingQueueItems(previousQueue.value?.items ?? []),
        assetRegistration: externalAssetRegistrationBinding(registration),
        registrationPendingBuild: true
      };
      // Output configuration must be selected again after a director changes the asset source.
      delete nextQueue.validationReceipt;
      delete nextQueue.emptyDelivery;
      delete nextQueue.conditionMatching;
      delete nextQueue.apiPromptBatch;
      delete nextQueue.builtinPromptBatch;
      delete nextQueue.activeScope;
      delete nextQueue.operation;
      delete nextQueue.referenceRedraw;
      const publicationCandidate = externalPublicationCandidate(registration);
      const publicationOperationId = operationId ?? `external-workbook:${registration.sha256}`;
      try {
        await transactionalCommit(cacheRoot, 'external_asset_registration', new Map(), {
          operations: [
            { action: 'delete', target: storage.builtinPromptPreset },
            { action: 'delete', target: storage.promptBranchMatches },
            { action: 'write-json', target: storage.externalAssetRegistration, value: registration },
            {
              action: 'write-json',
              target: queuePath,
              value: nextQueue,
              expectedBeforeExists: previousQueue.exists,
              expectedBeforeSha256: previousQueue.sha256
            }
          ]
        });
      } catch (error) {
        transactionFailure('commit', error);
      }
      const catalog = new FormalAssetCatalog(storage.formalAssetCatalog);
      let publicationReference;
      try {
        publicationReference = await catalog.publish(
          publicationCandidate,
          expectedCurrentRef,
          publicationOperationId
        );
      } catch (error) {
        const committedRevision = await catalog.readCurrent().catch(() => null);
        if (committedRevision?.operationId === publicationOperationId
          && committedRevision.reference.assetsSha256 === assetsSha256(publicationCandidate.assets)) {
          publicationReference = committedRevision.reference;
        }
        if (publicationReference === undefined) {
          try {
            await transactionalCommit(cacheRoot, 'external_asset_publication_rollback', new Map(), {
              operations: [
                restoreOperation(storage.builtinPromptPreset, previousPreset, {
                  exists: false,
                  sha256: null
                }),
                restoreOperation(storage.promptBranchMatches, previousRouting, {
                  exists: false,
                  sha256: null
                }),
                restoreOperation(storage.externalAssetRegistration, previousRegistration, {
                  exists: true,
                  sha256: serializedJsonSha256(registration)
                }),
                restoreOperation(queuePath, previousQueue, {
                  exists: true,
                  sha256: serializedJsonSha256(nextQueue)
                })
              ]
            });
          } catch (rollbackError) {
            fail(
              'ASSET_REGISTRATION_PUBLICATION_ROLLBACK_FAILED',
              '正式资产发布失败，兼容资产状态尚未安全恢复',
              { status: 503, cause: new AggregateError([error, rollbackError]) }
            );
          }
          publicationFailure(error);
        }
      }
      return Object.freeze({
        projectId: id,
        publicationReference,
        registration: publicRegistration(registration)
      });
    } finally {
      await rm(tempDirectory, { recursive: true, force: true }).catch(() => {});
    }
  };

  return Object.freeze({ registerWorkbook });
};
