import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { mkdtemp, lstat, open, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';

import {
  recoverPendingTransaction,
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
import {
  externalAssetRegistrationBinding,
  externalAssetRegistrationBindingFromQueue
} from '../../engine/scripts/lib/image_queue_asset_source.mjs';
import { MAX_IMAGE_QUEUE_BYTES } from '../../engine/scripts/lib/image_queue_limits.mjs';
import {
  builtinPromptBatchMatchesCatalog,
  validateApiPromptBatch,
  validateBuiltinPromptBatch
} from '../../engine/scripts/lib/pipeline_runtime.mjs';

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

const readExistingFormalAssets = (projectRoot, target) => readProjectJsonSnapshot({
  projectRoot,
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

const writeJsonExclusive = async (target, value) => {
  const handle = await open(target, 'wx', 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(value)}\n`, 'utf8');
    await handle.sync();
  } finally {
    await handle.close().catch(() => {});
  }
};

const runFixedQueueBuilder = async ({ queueBuilderScript, projectRoot, registrationPath }) => {
  if (typeof queueBuilderScript !== 'string' || !isAbsolute(queueBuilderScript)) {
    fail('ASSET_TABLE_QUEUE_BUILDER_UNAVAILABLE', '资产表队列构建组件不可用', { status: 503 });
  }
  let script;
  try {
    const [info, canonical] = await Promise.all([lstat(queueBuilderScript), realpath(queueBuilderScript)]);
    if (!info.isFile() || info.isSymbolicLink()) throw new Error('queue builder is not an ordinary file');
    script = canonical;
  } catch (cause) {
    fail('ASSET_TABLE_QUEUE_BUILDER_UNAVAILABLE', '资产表队列构建组件不可用', {
      status: 503,
      cause
    });
  }
  await new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [
      script,
      projectRoot,
      `--asset-table-json=${registrationPath}`
    ], {
      cwd: projectRoot,
      env: process.env,
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true
    });
    let errorText = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      if (errorText.length < 16 * 1024) errorText += chunk.slice(0, 16 * 1024 - errorText.length);
    });
    child.once('error', (cause) => rejectPromise(new ExternalAssetRegistrationServiceError(
      'ASSET_TABLE_QUEUE_BUILD_FAILED',
      '根据资产表建立批量队列失败',
      { status: 503, cause }
    )));
    child.once('close', (exitCode) => {
      if (exitCode === 0) resolvePromise();
      else rejectPromise(new ExternalAssetRegistrationServiceError(
        'ASSET_TABLE_QUEUE_BUILD_FAILED',
        '根据资产表建立批量队列失败',
        { status: 409, cause: errorText.trim() ? new Error(errorText.trim()) : null }
      ));
    });
  });
};

/**
 * Receives the workbook selected by the user, validates it, then atomically
 * installs its normalized registration and invalidates queue state bound to
 * specific assets while preserving reusable Prompt configuration.
 */
export const createExternalAssetRegistrationService = ({
  resolveProjectRoot,
  materializeProjectRuntime,
  now = () => new Date(),
  parseWorkbook = parseExternalAssetWorkbook,
  transactionalCommit = transactionalCommitJson,
  recoverTransaction = recoverPendingTransaction,
  queueBuilderScript = null,
  runQueueBuilder = null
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
  if (runQueueBuilder !== null && typeof runQueueBuilder !== 'function') {
    throw new TypeError('runQueueBuilder must be a function or null');
  }

  const registerWorkbook = async ({ projectId, filename, stream }) => {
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
      const registration = await parseUploadedWorkbook({
        parseWorkbook,
        filePath: tempWorkbook,
        filename: safeFilename,
        registeredAt: timestamp.toISOString()
      });
      const storage = screenplayStoragePaths(cacheRoot);
      try {
        await recoverTransaction(cacheRoot);
      } catch (error) {
        transactionFailure('recovery', error);
      }
      const queuePath = storage.imageQueue;
      const [previousQueue, previousFormalAssets, previousRegistration] = await Promise.all([
        readExistingQueue(projectRoot, queuePath),
        readExistingFormalAssets(projectRoot, storage.formalAssets),
        readProjectJsonSnapshot({
          projectRoot,
          target: storage.externalAssetRegistration,
          errors: {
            unavailable: { code: 'EXTERNAL_ASSET_ROUTE_UNAVAILABLE', message: '外部资产路线暂时无法读取' },
            unsafe: { code: 'EXTERNAL_ASSET_ROUTE_INVALID', message: '外部资产路线文件不安全' },
            tooLarge: { code: 'EXTERNAL_ASSET_ROUTE_INVALID', message: '外部资产路线文件过大' },
            invalid: { code: 'EXTERNAL_ASSET_ROUTE_INVALID', message: '外部资产路线文件无效' }
          }
        })
      ]);
      if (previousFormalAssets.exists && !previousRegistration.exists) {
        fail(
          'EXTERNAL_ASSET_ROUTE_MISMATCH',
          '内部剧本项目不能切换为外部资产表；请新建项目',
          { status: 409 }
        );
      }
      if (previousRegistration.exists) {
        try {
          externalAssetRegistrationBinding(previousRegistration.value);
        } catch (cause) {
          fail('EXTERNAL_ASSET_ROUTE_INVALID', '外部资产路线元数据无效', {
            status: 409,
            cause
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
      const nextQueue = {
        ...(previousQueue.value ?? { version: 4, items: [] }),
        version: 4,
        items: [],
        assetRegistration: externalAssetRegistrationBinding(registration),
        registrationPendingBuild: true
      };
      const storedRegistration = externalAssetRegistrationBinding(registration);
      // Exact asset bindings must be rebuilt; generic and category Prompt choices remain reusable.
      delete nextQueue.validationReceipt;
      delete nextQueue.emptyDelivery;
      delete nextQueue.conditionMatching;
      if (!validateApiPromptBatch(nextQueue.apiPromptBatch)) delete nextQueue.apiPromptBatch;
      if (!validateBuiltinPromptBatch(nextQueue.builtinPromptBatch)
        || !builtinPromptBatchMatchesCatalog(nextQueue.builtinPromptBatch)) {
        delete nextQueue.builtinPromptBatch;
      }
      delete nextQueue.activeScope;
      delete nextQueue.operation;
      delete nextQueue.referenceRedraw;
      try {
        await transactionalCommit(cacheRoot, 'external_asset_registration', new Map(), {
          operations: [
            { action: 'delete', target: storage.promptBranchMatches },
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
      return Object.freeze({
        projectId: id,
        registration: publicRegistration(registration)
      });
    } finally {
      await rm(tempDirectory, { recursive: true, force: true }).catch(() => {});
    }
  };

  const buildQueueFromWorkbook = async ({ projectId, filename, stream }) => {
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
    const tempDirectory = await mkdtemp(join(tmpdir(), 'ka-asset-table-queue-'));
    const tempWorkbook = join(tempDirectory, 'workbook.xlsx');
    const tempRegistration = join(tempDirectory, 'registration.json');
    try {
      await writeUpload(stream, tempWorkbook);
      const registration = await parseUploadedWorkbook({
        parseWorkbook,
        filePath: tempWorkbook,
        filename: safeFilename,
        registeredAt: timestamp.toISOString()
      });
      await writeJsonExclusive(tempRegistration, registration);
      await (runQueueBuilder ?? runFixedQueueBuilder)({
        queueBuilderScript,
        projectRoot,
        registrationPath: tempRegistration
      });
      const queue = await readExistingQueue(projectRoot, screenplayStoragePaths(cacheRoot).imageQueue);
      const binding = externalAssetRegistrationBindingFromQueue(queue.value);
      if (!queue.exists || binding?.sha256 !== registration.sha256
        || queue.value.registrationPendingBuild === true
        || queue.value.eligibilityFingerprint !== `external:${registration.sha256}`
        || queue.value.items.length !== registration.assetCount
        || typeof queue.value.builtAt !== 'string'
        || !Number.isFinite(Date.parse(queue.value.builtAt))) {
        fail('ASSET_TABLE_QUEUE_BUILD_INVALID', '资产表队列构建结果无效', { status: 409 });
      }
      return Object.freeze({
        projectId: id,
        source: Object.freeze({
          filename: registration.filename,
          sha256: registration.sha256,
          assetCount: registration.assetCount
        }),
        queue: Object.freeze({
          version: queue.value.version,
          builtAt: queue.value.builtAt,
          itemCount: queue.value.items.length
        })
      });
    } finally {
      await rm(tempDirectory, { recursive: true, force: true }).catch(() => {});
    }
  };

  return Object.freeze({ registerWorkbook, buildQueueFromWorkbook });
};
