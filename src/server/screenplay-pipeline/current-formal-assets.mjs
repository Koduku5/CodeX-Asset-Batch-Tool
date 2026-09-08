import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { assertProductionPublicationReady } from '../../../engine/scripts/lib/production-publication-guard.mjs';
import { withIdentityReviewOwner } from './merge-lock-execution.mjs';

import {
  createCurrentFormalAssetsDocument,
  readCurrentFormalAssetsFile
} from '../../../engine/scripts/lib/formal-assets-contract.mjs';
import {
  recoverPendingTransaction,
  transactionalCommitJson,
  withRecoveredPipelineTransactionSnapshot
} from '../../../engine/scripts/lib/pipeline-runtime/transaction-protocol.mjs';
import {
  currentScreenplayStoragePaths,
  projectOwnerPath
} from '../../../engine/scripts/lib/project-storage-layout.mjs';

const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const MAX_OPERATION_ID_LENGTH = 1024;
const MAX_RECEIPT_BYTES = 32 * 1024;
const RECEIPT_KEYS = [
  'kind', 'operationId', 'requestSha256', 'resultSha256', 'version'
];

export class CurrentFormalAssetsError extends Error {
  constructor(code, message, { cause = null } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'CurrentFormalAssetsError';
    this.code = code;
  }
}

const fail = (code, message, options) => { throw new CurrentFormalAssetsError(code, message, options); };
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const exactKeys = (value, keys) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join('\0') === [...keys].sort().join('\0');
const serializedDocumentSha256 = (document) => sha256(
  Buffer.from(`${JSON.stringify(document, null, 2)}\n`, 'utf8')
);

const pathsFor = (projectRoot) => {
  if (typeof projectRoot !== 'string' || !projectRoot) {
    throw new TypeError('projectRoot must be a non-empty string');
  }
  const screenplayRoot = projectOwnerPath(projectRoot, 'screenplay');
  return {
    screenplayRoot,
    storage: currentScreenplayStoragePaths(screenplayRoot)
  };
};

const operationReceiptPath = (storage, operationId) => join(
  storage.formalAssetsOperations,
  `${sha256(Buffer.from(operationId, 'utf8'))}.json`
);

const validateOperation = (operationId) => {
  if (typeof operationId !== 'string' || !operationId.trim()
    || operationId.length > MAX_OPERATION_ID_LENGTH || /[\u0000\r\n]/u.test(operationId)) {
    fail('INVALID_OPERATION_ID', '正式资产 operationId 无效');
  }
  return operationId;
};

const readReceipt = async (target) => {
  let info;
  try {
    info = await lstat(target);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  if (!info.isFile() || info.isSymbolicLink() || info.size < 1 || info.size > MAX_RECEIPT_BYTES) {
    fail('FORMAL_ASSETS_STATE_INVALID', '正式资产 operation receipt 不安全');
  }
  let value;
  try {
    value = JSON.parse(await readFile(target, 'utf8'));
  } catch (cause) {
    fail('FORMAL_ASSETS_STATE_INVALID', '正式资产 operation receipt 无效', { cause });
  }
  if (!exactKeys(value, RECEIPT_KEYS)
    || value.version !== 1 || value.kind !== 'formal-assets-operation'
    || typeof value.operationId !== 'string' || !value.operationId
    || !SHA256_PATTERN.test(value.requestSha256 ?? '')
    || !SHA256_PATTERN.test(value.resultSha256 ?? '')) {
    fail('FORMAL_ASSETS_STATE_INVALID', '正式资产 operation receipt 信封无效');
  }
  return value;
};

const readAfterRecovery = async ({ screenplayRoot, storage }) => {
  try {
    return await withRecoveredPipelineTransactionSnapshot(
      screenplayRoot,
      () => readCurrentFormalAssetsFile(storage.formalAssets)
    );
  } catch (cause) {
    if (cause instanceof CurrentFormalAssetsError) throw cause;
    fail('FORMAL_ASSETS_STATE_INVALID', '当前正式资产无法安全读取或恢复', { cause });
  }
};

export const readCurrentFormalAssets = async (projectRoot) => {
  const paths = pathsFor(projectRoot);
  return readAfterRecovery(paths);
};

export const withdrawIncompleteCurrentFormalAssets = async (projectRoot, {
  expectedSha256
}) => {
  if (!SHA256_PATTERN.test(expectedSha256 ?? '')) {
    fail('FORMAL_ASSETS_CURRENT_MISMATCH', '待撤回正式资产 expectedSha256 无效');
  }
  const paths = pathsFor(projectRoot);
  await recoverPendingTransaction(paths.screenplayRoot).catch((cause) => {
    fail('FORMAL_ASSETS_STATE_INVALID', '当前正式资产事务无法恢复', { cause });
  });
  const current = await readCurrentFormalAssetsFile(paths.storage.formalAssets, { optional: false });
  if (current.sha256 !== expectedSha256) {
    fail('FORMAL_ASSETS_CURRENT_MISMATCH', '待撤回正式资产已变化');
  }
  try {
    await transactionalCommitJson(paths.screenplayRoot, 'formal_assets_withdraw_incomplete', new Map(), {
      operations: [{
        action: 'delete',
        target: paths.storage.formalAssets,
        expectedBeforeExists: true,
        expectedBeforeSha256: expectedSha256
      }]
    });
  } catch (cause) {
    fail('FORMAL_ASSETS_CURRENT_MISMATCH', '未完成正式资产无法安全撤回', { cause });
  }
};

const writeCurrentFormalAssetsUnderOwner = async (projectRoot, {
  expectedSha256,
  operationId,
  assets
}) => {
  await assertProductionPublicationReady(projectRoot);
  if (expectedSha256 !== null && !SHA256_PATTERN.test(expectedSha256 ?? '')) {
    fail('FORMAL_ASSETS_CURRENT_MISMATCH', '正式资产 expectedSha256 无效');
  }
  const operation = validateOperation(operationId);
  let document;
  try {
    document = createCurrentFormalAssetsDocument(assets);
  } catch (cause) {
    fail('FORMAL_ASSETS_INVALID', cause.message, { cause });
  }
  const requestSha256 = sha256(Buffer.from(JSON.stringify({
    expectedSha256,
    document
  }), 'utf8'));
  const resultSha256 = serializedDocumentSha256(document);
  const paths = pathsFor(projectRoot);
  const receiptPath = operationReceiptPath(paths.storage, operation);

  await recoverPendingTransaction(paths.screenplayRoot).catch((cause) => {
    fail('FORMAL_ASSETS_STATE_INVALID', '当前正式资产事务无法恢复', { cause });
  });
  const replay = await readReceipt(receiptPath);
  if (replay !== null) {
    if (replay.operationId !== operation || replay.requestSha256 !== requestSha256) {
      fail('FORMAL_ASSETS_OPERATION_CONFLICT', '正式资产 operationId 已绑定其他写入');
    }
    const current = await readCurrentFormalAssetsFile(paths.storage.formalAssets, { optional: false });
    if (current.sha256 !== replay.resultSha256) {
      fail('FORMAL_ASSETS_OPERATION_SUPERSEDED', '该正式资产 operation 已提交，但 current 已继续更新');
    }
    return current;
  }

  const current = await readCurrentFormalAssetsFile(paths.storage.formalAssets);
  const currentSha256 = current?.sha256 ?? null;
  if (currentSha256 !== expectedSha256) {
    fail('FORMAL_ASSETS_CURRENT_MISMATCH', '当前正式资产已变化，请重新读取后再写入');
  }
  const receipt = {
    version: 1,
    kind: 'formal-assets-operation',
    operationId: operation,
    requestSha256,
    resultSha256
  };
  try {
    await transactionalCommitJson(paths.screenplayRoot, 'formal_assets_current', new Map(), {
      operations: [
        {
          action: 'write-json',
          target: paths.storage.formalAssets,
          value: document,
          expectedBeforeExists: current !== null,
          expectedBeforeSha256: currentSha256
        },
        {
          action: 'write-json',
          target: receiptPath,
          value: receipt,
          expectedBeforeExists: false,
          expectedBeforeSha256: null
        }
      ]
    });
  } catch (cause) {
    const committedReceipt = await readReceipt(receiptPath).catch(() => null);
    if (committedReceipt?.operationId === operation
      && committedReceipt.requestSha256 === requestSha256) {
      const committed = await readCurrentFormalAssetsFile(paths.storage.formalAssets, { optional: false });
      if (committed.sha256 === committedReceipt.resultSha256) return committed;
    }
    fail('FORMAL_ASSETS_CURRENT_MISMATCH', '当前正式资产并发写入冲突', { cause });
  }
  return Object.freeze({ document: structuredClone(document), sha256: resultSha256 });
};

export const writeCurrentFormalAssets = (projectRoot, request) => withIdentityReviewOwner(
  projectRoot, request.operationId, () => writeCurrentFormalAssetsUnderOwner(projectRoot, request)
);
