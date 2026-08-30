import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { mkdtemp, lstat, open, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';

import {
  recoverPendingTransaction,
  transactionalCommitJson
} from '../../engine/scripts/lib/pipeline-runtime/transaction-protocol.mjs';
import {
  parseExternalAssetWorkbook,
  validateExternalAssetRegistration
} from '../../engine/scripts/lib/workbook/external-asset-registration.mjs';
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

const readProjectJsonSnapshot = async ({ projectRoot, target, errors }) => {
  let info;
  let canonical;
  try {
    [info, canonical] = await Promise.all([lstat(target), realpath(target)]);
  } catch (error) {
    if (error?.code === 'ENOENT') return Object.freeze({ value: null, exists: false, sha256: null });
    fail(errors.unavailable.code, errors.unavailable.message, { status: 503, cause: error });
  }
  if (!info.isFile() || info.isSymbolicLink() || info.size < 1 || !isInside(projectRoot, canonical)) {
    fail(errors.unsafe.code, errors.unsafe.message, { status: 409 });
  }
  if (info.size > MAX_IMAGE_QUEUE_BYTES) {
    fail(errors.tooLarge.code, errors.tooLarge.message, { status: 409 });
  }
  const raw = await readFile(canonical);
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

const readExistingQueue = async (projectRoot, queuePath) => {
  const snapshot = await readProjectJsonSnapshot({
    projectRoot,
    target: queuePath,
    errors: {
      unavailable: { code: 'QUEUE_STATE_UNAVAILABLE', message: '现有出图队列暂时无法读取' },
      unsafe: { code: 'QUEUE_STATE_UNSAFE', message: '现有出图队列不是安全的项目文件' },
      tooLarge: { code: 'QUEUE_STATE_TOO_LARGE', message: '现有出图队列超过 64 MiB 安全上限，请先归档或重建队列' },
      invalid: { code: 'QUEUE_STATE_INVALID', message: '现有出图队列不是有效 JSON，已停止注册以保护原队列' }
    }
  });
  if (!snapshot.exists) return snapshot;
  if (!snapshot.value || typeof snapshot.value !== 'object' || Array.isArray(snapshot.value)
    || ![4, 5].includes(snapshot.value.version) || !Array.isArray(snapshot.value.items)) {
    fail('QUEUE_STATE_INVALID', '现有出图队列结构无效，已停止注册以保护原队列', { status: 409 });
  }
  return snapshot;
};

const readCompatibilitySnapshot = (projectRoot, target) => readProjectJsonSnapshot({
  projectRoot,
  target,
  errors: {
    unavailable: { code: 'COMPATIBILITY_STATE_UNAVAILABLE', message: '兼容资产状态暂时无法读取' },
    unsafe: { code: 'COMPATIBILITY_STATE_UNSAFE', message: '兼容资产状态不是安全的项目文件' },
    tooLarge: { code: 'COMPATIBILITY_STATE_UNSAFE', message: '兼容资产状态不是安全的项目文件' },
    invalid: { code: 'COMPATIBILITY_STATE_INVALID', message: '兼容资产状态不是有效 JSON' }
  }
});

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

const publicationJournal = ({ operationId, expectedCurrentRef, registration, candidate }) => Object.freeze({
  version: 1,
  kind: 'external-asset-formal-publication',
  operationId,
  expectedCurrentRef,
  registrationSha256: serializedJsonSha256(registration),
  assetsSha256: assetsSha256(candidate.assets)
});

const validatePublicationJournal = (value) => {
  const fields = [
    'assetsSha256',
    'expectedCurrentRef',
    'kind',
    'operationId',
    'registrationSha256',
    'version'
  ];
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).sort().join('\0') !== fields.join('\0')
    || value.version !== 1 || value.kind !== 'external-asset-formal-publication'
    || typeof value.operationId !== 'string'
    || !/^[a-f0-9]{64}$/u.test(value.registrationSha256)
    || !/^[a-f0-9]{64}$/u.test(value.assetsSha256)) {
    fail(
      'ASSET_REGISTRATION_PUBLICATION_RECOVERY_FAILED',
      '外部资产发布恢复记录无效，已停止继续发布',
      { status: 409 }
    );
  }
  return value;
};

const publishOrConfirm = async ({ catalog, candidate, expectedCurrentRef, operationId }) => {
  try {
    return await catalog.publish(candidate, expectedCurrentRef, operationId);
  } catch (error) {
    const committedRevision = await catalog.readCurrent().catch(() => null);
    if (committedRevision?.operationId === operationId
      && committedRevision.reference.assetsSha256 === assetsSha256(candidate.assets)) {
      return committedRevision.reference;
    }
    throw error;
  }
};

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

  const clearPublicationJournal = async (cacheRoot, journalPath, journalSha256) => {
    await transactionalCommit(cacheRoot, 'external_asset_publication_complete', new Map(), {
      operations: [{
        action: 'delete',
        target: journalPath,
        expectedBeforeExists: true,
        expectedBeforeSha256: journalSha256
      }]
    });
  };

  const recoverExternalPublication = async ({ projectRoot, cacheRoot, storage }) => {
    const journalSnapshot = await readCompatibilitySnapshot(
      projectRoot,
      storage.externalAssetPublicationJournal
    );
    if (!journalSnapshot.exists) return;
    const journal = validatePublicationJournal(journalSnapshot.value);
    const registrationSnapshot = await readCompatibilitySnapshot(
      projectRoot,
      storage.externalAssetRegistration
    );
    if (!registrationSnapshot.exists
      || registrationSnapshot.sha256 !== journal.registrationSha256
      || !validateExternalAssetRegistration(registrationSnapshot.value, {
        sheetOrder: EXTERNAL_ASSET_SHEET_ORDER
      })) {
      fail(
        'ASSET_REGISTRATION_PUBLICATION_RECOVERY_FAILED',
        '外部资产发布恢复记录与兼容登记不一致，已停止继续发布',
        { status: 409 }
      );
    }
    const candidate = externalPublicationCandidate(registrationSnapshot.value);
    if (assetsSha256(candidate.assets) !== journal.assetsSha256) {
      fail(
        'ASSET_REGISTRATION_PUBLICATION_RECOVERY_FAILED',
        '外部资产发布恢复记录与正式候选不一致，已停止继续发布',
        { status: 409 }
      );
    }
    try {
      await publishOrConfirm({
        catalog: new FormalAssetCatalog(storage.formalAssetCatalog),
        candidate,
        expectedCurrentRef: journal.expectedCurrentRef,
        operationId: journal.operationId
      });
      await clearPublicationJournal(
        cacheRoot,
        storage.externalAssetPublicationJournal,
        journalSnapshot.sha256
      );
    } catch (cause) {
      fail(
        'ASSET_REGISTRATION_PUBLICATION_RECOVERY_FAILED',
        '上次外部资产发布尚未安全恢复，暂时无法继续注册',
        { status: 503, cause }
      );
    }
  };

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
      await recoverExternalPublication({ projectRoot, cacheRoot, storage });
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
      const pendingPublicationJournal = publicationJournal({
        operationId: publicationOperationId,
        expectedCurrentRef,
        registration,
        candidate: publicationCandidate
      });
      const pendingPublicationJournalSha256 = serializedJsonSha256(pendingPublicationJournal);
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
            },
            {
              action: 'write-json',
              target: storage.externalAssetPublicationJournal,
              value: pendingPublicationJournal,
              expectedBeforeExists: false,
              expectedBeforeSha256: null
            }
          ]
        });
      } catch (error) {
        transactionFailure('commit', error);
      }
      const catalog = new FormalAssetCatalog(storage.formalAssetCatalog);
      let publicationReference;
      try {
        publicationReference = await publishOrConfirm({
          catalog,
          candidate: publicationCandidate,
          expectedCurrentRef,
          operationId: publicationOperationId
        });
      } catch (error) {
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
              }),
              {
                action: 'delete',
                target: storage.externalAssetPublicationJournal,
                expectedBeforeExists: true,
                expectedBeforeSha256: pendingPublicationJournalSha256
              }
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
      try {
        await clearPublicationJournal(
          cacheRoot,
          storage.externalAssetPublicationJournal,
          pendingPublicationJournalSha256
        );
      } catch (cause) {
        fail(
          'ASSET_REGISTRATION_PUBLICATION_RECOVERY_FAILED',
          '正式资产已发布，但恢复记录尚未安全清理',
          { status: 503, cause }
        );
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
