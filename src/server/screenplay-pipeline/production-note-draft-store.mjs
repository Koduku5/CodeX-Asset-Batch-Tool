import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import {
  acquirePipelineLock,
  releasePipelineLock
} from '../../../engine/scripts/lib/pipeline-runtime/lock-protocol.mjs';
import {
  currentScreenplayStoragePaths,
  projectOwnerPath
} from '../../../engine/scripts/lib/project-storage-layout.mjs';
import { writeJsonFileAtomic } from '../storage/atomic-json-file.mjs';
import { fail } from './contracts.mjs';

const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const MAX_DRAFT_BYTES = 128 * 1024 * 1024;
const MAX_DRAFT_ENTRIES = 50_000;
const MAX_PRODUCTION_NOTES_LENGTH = 1024 * 1024;
const MAX_LOCK_ATTEMPTS = 1000;
const LOCK_RETRY_DELAY_MS = 10;
const IDENTIFIER_PATTERN = /^[^\u0000-\u001f\u007f-\u009f]{1,512}$/u;
const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const exactKeys = (value, keys) => value !== null && typeof value === 'object'
  && !Array.isArray(value)
  && Object.keys(value).sort().join('\0') === [...keys].sort().join('\0');
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const serializedSha256 = (document) => sha256(
  Buffer.from(`${JSON.stringify(document, null, 2)}\n`, 'utf8')
);
const pathsFor = (projectRoot) => currentScreenplayStoragePaths(
  projectOwnerPath(projectRoot, 'screenplay')
);

const validateSourceSeal = (sourceSeal) => {
  if (!exactKeys(sourceSeal, ['sealHash', 'sealId'])
    || typeof sourceSeal.sealId !== 'string' || !sourceSeal.sealId
    || !SHA256_PATTERN.test(sourceSeal.sealHash ?? '')) {
    fail('PRODUCTION_NOTE_DRAFT_INVALID', '制作说明草稿缺少当前人工审核封存身份');
  }
  return Object.freeze(structuredClone(sourceSeal));
};

const validateAssetIds = (assetIds) => {
  if (!Array.isArray(assetIds) || assetIds.length > MAX_DRAFT_ENTRIES
    || assetIds.some((assetId) => typeof assetId !== 'string' || !assetId.trim())
    || new Set(assetIds).size !== assetIds.length) {
    fail('PRODUCTION_NOTE_DRAFT_INVALID', '制作说明草稿 assetIds 无效');
  }
  return assetIds.map((assetId) => assetId.trim());
};

const validateUncertainDispatch = (value) => {
  const hasNoIdentity = value?.threadId === null && value?.turnId === null;
  const hasExactIdentity = IDENTIFIER_PATTERN.test(value?.threadId ?? '')
    && IDENTIFIER_PATTERN.test(value?.turnId ?? '');
  const hasThreadOnly = IDENTIFIER_PATTERN.test(value?.threadId ?? '') && value?.turnId === null;
  if (!exactKeys(value, ['operationId', 'status', 'threadId', 'turnId'])
    || !IDENTIFIER_PATTERN.test(value.operationId ?? '')
    || !['dispatch_armed', 'outcome_unknown'].includes(value.status)
    || (value.status === 'dispatch_armed' && !hasNoIdentity)
    || (!hasNoIdentity && !hasExactIdentity && !hasThreadOnly)) {
    fail('PRODUCTION_NOTE_DRAFT_INVALID', '制作说明草稿未知 dispatch 无效');
  }
  return structuredClone(value);
};

const createDocument = ({ sourceSeal, assetIds }) => {
  const seal = validateSourceSeal(sourceSeal);
  return {
    version: 1,
    kind: 'production-notes-draft',
    sourceSeal: seal,
    entries: validateAssetIds(assetIds).map((assetId) => ({
      assetId,
      productionNotes: '',
      completed: false,
      attemptCount: 0
    }))
  };
};

const validateDocument = (value) => {
  if (!exactKeys(value, ['entries', 'kind', 'sourceSeal', 'version'])
    || value.version !== 1 || value.kind !== 'production-notes-draft'
    || !Array.isArray(value.entries) || value.entries.length > MAX_DRAFT_ENTRIES) {
    fail('PRODUCTION_NOTE_DRAFT_INVALID', '制作说明草稿信封无效');
  }
  const sourceSeal = validateSourceSeal(value.sourceSeal);
  const seen = new Set();
  const entries = value.entries.map((entry) => {
    const hasUncertainDispatch = Object.hasOwn(entry ?? {}, 'uncertainDispatch');
    const hasRetry = Object.hasOwn(entry ?? {}, 'retryState');
    if (!exactKeys(entry, ['assetId', 'attemptCount', 'completed', 'productionNotes',
      ...(hasUncertainDispatch ? ['uncertainDispatch'] : []), ...(hasRetry ? ['retryState'] : [])])
      || typeof entry.assetId !== 'string' || !entry.assetId.trim()
      || seen.has(entry.assetId)
      || typeof entry.completed !== 'boolean'
      || !Number.isSafeInteger(entry.attemptCount) || entry.attemptCount < 0
      || typeof entry.productionNotes !== 'string') {
      fail('PRODUCTION_NOTE_DRAFT_INVALID', '制作说明草稿条目无效');
    }
    if (hasRetry && (!exactKeys(entry.retryState, ['failures', 'limit', 'grants'])
      || !Number.isSafeInteger(entry.retryState.failures) || entry.retryState.failures < 0
      || !Number.isSafeInteger(entry.retryState.limit) || entry.retryState.limit < 6 || entry.retryState.failures > entry.retryState.limit
      || !Array.isArray(entry.retryState.grants) || entry.retryState.grants.some(value => typeof value !== 'string'))) {
      fail('PRODUCTION_NOTE_DRAFT_INVALID', '制作说明失败预算无效');
    }
    const productionNotes = entry.productionNotes.replace(/\r\n?/gu, '\n').trim();
    if (productionNotes.length > MAX_PRODUCTION_NOTES_LENGTH
      || (entry.completed && (!productionNotes || entry.attemptCount < 1))
      || (!entry.completed && productionNotes)
      || (hasUncertainDispatch && (entry.completed || entry.attemptCount < 1))) {
      fail('PRODUCTION_NOTE_DRAFT_INVALID', '制作说明草稿完成状态无效');
    }
    seen.add(entry.assetId);
    return {
      assetId: entry.assetId,
      productionNotes,
      completed: entry.completed,
      attemptCount: entry.attemptCount,
      ...(hasRetry ? { retryState: structuredClone(entry.retryState) } : {}),
      ...(hasUncertainDispatch
        ? { uncertainDispatch: validateUncertainDispatch(entry.uncertainDispatch) }
        : {})
    };
  });
  return { version: 1, kind: 'production-notes-draft', sourceSeal, entries };
};

const readDraftFile = async (target) => {
  let info;
  try {
    info = await lstat(target);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  if (!info.isFile() || info.isSymbolicLink() || info.size < 1 || info.size > MAX_DRAFT_BYTES) {
    fail('PRODUCTION_NOTE_DRAFT_INVALID', '制作说明草稿不是安全的普通文件');
  }
  let document;
  try {
    document = validateDocument(JSON.parse(await readFile(target, 'utf8')));
  } catch (error) {
    if (error?.code === 'PRODUCTION_NOTE_DRAFT_INVALID') throw error;
    fail('PRODUCTION_NOTE_DRAFT_INVALID', '制作说明草稿无法读取', error);
  }
  return Object.freeze({ document, sha256: serializedSha256(document) });
};

const sameSourceSeal = (left, right) => left?.sealId === right?.sealId
  && left?.sealHash === right?.sealHash;

const initialRetry = () => ({ failures: 0, limit: 6, grants: [] });

export class ProductionNoteDraftStore {
  constructor(projectRoot) {
    const paths = pathsFor(projectRoot);
    this.target = paths.productionNotesDraft;
    this.lockTarget = paths.productionNotesDraftLock;
  }

  async #withLock(operation) {
    await mkdir(dirname(this.target), { recursive: true });
    await mkdir(dirname(this.lockTarget), { recursive: true });
    let lock = null;
    for (let attempt = 0; attempt < MAX_LOCK_ATTEMPTS && lock === null; attempt += 1) {
      try {
        lock = await acquirePipelineLock(this.lockTarget, {
          kind: 'production_notes_draft', key: 'current', leaseMode: 'transient'
        }, { checkTransaction: false, recoverStale: attempt % 100 === 0 });
      } catch (error) {
        if (error?.code !== 'PIPELINE_LOCKED') throw error;
        await wait(LOCK_RETRY_DELAY_MS);
      }
    }
    if (lock === null) fail('PRODUCTION_NOTE_DRAFT_BUSY', '制作说明草稿正在由其他进程更新');
    try {
      return await operation();
    } finally {
      await releasePipelineLock(this.lockTarget, { token: lock.token });
    }
  }

  readCurrent() {
    return readDraftFile(this.target);
  }

  initialize({ sourceSeal, assetIds }) {
    const expected = createDocument({ sourceSeal, assetIds });
    return this.#withLock(async () => {
      const current = await readDraftFile(this.target);
      if (current !== null && sameSourceSeal(current.document.sourceSeal, expected.sourceSeal)) {
        if (JSON.stringify(current.document.entries.map(({ assetId }) => assetId))
          !== JSON.stringify(expected.entries.map(({ assetId }) => assetId))) {
          fail('PRODUCTION_NOTE_DRAFT_SOURCE_MISMATCH', '制作说明草稿与当前审核通过队列不一致');
        }
        return current;
      }
      await writeJsonFileAtomic(this.target, expected);
      return Object.freeze({ document: expected, sha256: serializedSha256(expected) });
    });
  }

  recordAttempt({ sourceSeal, assetId }) {
    const seal = validateSourceSeal(sourceSeal);
    if (typeof assetId !== 'string' || !assetId) {
      fail('PRODUCTION_NOTE_DRAFT_INVALID', '制作说明重试记录输入无效');
    }
    return this.#withLock(async () => {
      const current = await readDraftFile(this.target);
      if (current === null || !sameSourceSeal(current.document.sourceSeal, seal)) {
        fail('PRODUCTION_NOTE_DRAFT_SOURCE_MISMATCH', '制作说明草稿不属于当前审核通过队列');
      }
      const entryIndex = current.document.entries.findIndex((entry) => entry.assetId === assetId);
      const entry = entryIndex < 0 ? null : current.document.entries[entryIndex];
      if (entry === null) fail('PRODUCTION_NOTE_ASSET_NOT_FOUND', '制作说明目标草稿条目不存在');
      if (entry.completed) return Object.freeze({ entry: structuredClone(entry) });
      if (entry.uncertainDispatch) {
        fail('PRODUCTION_NOTE_INVOCATION_OUTCOME_UNKNOWN',
          '制作说明存在未核销的未知 dispatch，禁止启动新 turn');
      }
      const document = structuredClone(current.document);
      document.entries[entryIndex].attemptCount += 1;
      await writeJsonFileAtomic(this.target, document);
      return Object.freeze({ entry: structuredClone(document.entries[entryIndex]) });
    });
  }

  armDispatch({ sourceSeal, assetId, operationId }) {
    const seal = validateSourceSeal(sourceSeal);
    const dispatch = validateUncertainDispatch({
      operationId, status: 'dispatch_armed', threadId: null, turnId: null
    });
    if (typeof assetId !== 'string' || !assetId) {
      fail('PRODUCTION_NOTE_DRAFT_INVALID', '制作说明 dispatch 目标无效');
    }
    return this.#withLock(async () => {
      const current = await readDraftFile(this.target);
      if (current === null || !sameSourceSeal(current.document.sourceSeal, seal)) {
        fail('PRODUCTION_NOTE_DRAFT_SOURCE_MISMATCH', '制作说明草稿不属于当前审核通过队列');
      }
      const entryIndex = current.document.entries.findIndex((entry) => entry.assetId === assetId);
      const entry = entryIndex < 0 ? null : current.document.entries[entryIndex];
      if (entry === null) fail('PRODUCTION_NOTE_ASSET_NOT_FOUND', '制作说明目标草稿条目不存在');
      if (entry.completed || entry.attemptCount < 1) {
        fail('PRODUCTION_NOTE_DRAFT_CONFLICT', '制作说明 dispatch 不属于已开始的 attempt');
      }
      if (entry.uncertainDispatch) {
        fail('PRODUCTION_NOTE_INVOCATION_OUTCOME_UNKNOWN',
          '制作说明存在未核销的 dispatch，禁止重复派发');
      }
      const document = structuredClone(current.document);
      document.entries[entryIndex].uncertainDispatch = dispatch;
      await writeJsonFileAtomic(this.target, document);
      return Object.freeze({ entry: structuredClone(document.entries[entryIndex]) });
    });
  }

  recordDispatchIdentity({ sourceSeal, assetId, operationId, threadId, turnId }) {
    const seal = validateSourceSeal(sourceSeal);
    const exactDispatch = validateUncertainDispatch({
      operationId, status: 'outcome_unknown', threadId, turnId
    });
    if (typeof assetId !== 'string' || !assetId
      || !IDENTIFIER_PATTERN.test(threadId ?? '')
      || turnId !== null && !IDENTIFIER_PATTERN.test(turnId ?? '')) {
      fail('PRODUCTION_NOTE_DRAFT_INVALID', '制作说明 dispatch identity 无效');
    }
    return this.#withLock(async () => {
      const current = await readDraftFile(this.target);
      if (current === null || !sameSourceSeal(current.document.sourceSeal, seal)) {
        fail('PRODUCTION_NOTE_DRAFT_SOURCE_MISMATCH', '制作说明草稿不属于当前审核通过队列');
      }
      const entryIndex = current.document.entries.findIndex((entry) => entry.assetId === assetId);
      const entry = entryIndex < 0 ? null : current.document.entries[entryIndex];
      if (entry === null) fail('PRODUCTION_NOTE_ASSET_NOT_FOUND', '制作说明目标草稿条目不存在');
      const armedDispatch = {
        operationId, status: 'dispatch_armed', threadId: null, turnId: null
      };
      if (JSON.stringify(entry.uncertainDispatch) === JSON.stringify(exactDispatch)) {
        return Object.freeze({ entry: structuredClone(entry) });
      }
      const threadOnly = entry.uncertainDispatch?.operationId === operationId && entry.uncertainDispatch.status === 'outcome_unknown'
        && entry.uncertainDispatch.threadId === threadId && entry.uncertainDispatch.turnId === null;
      if (!threadOnly && JSON.stringify(entry.uncertainDispatch) !== JSON.stringify(armedDispatch)) {
        fail('PRODUCTION_NOTE_DRAFT_CONFLICT', '制作说明 dispatch identity 不能重新绑定');
      }
      const document = structuredClone(current.document);
      document.entries[entryIndex].uncertainDispatch = exactDispatch;
      await writeJsonFileAtomic(this.target, document);
      return Object.freeze({ entry: structuredClone(document.entries[entryIndex]) });
    });
  }

  recordUnknownOutcome({ sourceSeal, assetId, operationId, threadId = null, turnId = null }) {
    const seal = validateSourceSeal(sourceSeal);
    const uncertainDispatch = validateUncertainDispatch({
      operationId, status: 'outcome_unknown', threadId, turnId
    });
    if (typeof assetId !== 'string' || !assetId) {
      fail('PRODUCTION_NOTE_DRAFT_INVALID', '制作说明未知 dispatch 目标无效');
    }
    return this.#withLock(async () => {
      const current = await readDraftFile(this.target);
      if (current === null || !sameSourceSeal(current.document.sourceSeal, seal)) {
        fail('PRODUCTION_NOTE_DRAFT_SOURCE_MISMATCH', '制作说明草稿不属于当前审核通过队列');
      }
      const entryIndex = current.document.entries.findIndex((entry) => entry.assetId === assetId);
      const entry = entryIndex < 0 ? null : current.document.entries[entryIndex];
      if (entry === null) fail('PRODUCTION_NOTE_ASSET_NOT_FOUND', '制作说明目标草稿条目不存在');
      if (entry.completed || entry.attemptCount < 1) {
        fail('PRODUCTION_NOTE_DRAFT_CONFLICT', '未知 dispatch 不属于已开始的制作说明 attempt');
      }
      if (entry.uncertainDispatch) {
        const armedDispatch = {
          operationId, status: 'dispatch_armed', threadId: null, turnId: null
        };
        if (JSON.stringify(entry.uncertainDispatch) === JSON.stringify(armedDispatch)) {
          const document = structuredClone(current.document);
          document.entries[entryIndex].uncertainDispatch = uncertainDispatch;
          await writeJsonFileAtomic(this.target, document);
          return Object.freeze({ entry: structuredClone(document.entries[entryIndex]) });
        }
        if (JSON.stringify(entry.uncertainDispatch) !== JSON.stringify(uncertainDispatch)) {
          fail('PRODUCTION_NOTE_DRAFT_CONFLICT', '制作说明未知 dispatch identity 不能重新绑定');
        }
        return Object.freeze({ entry: structuredClone(entry) });
      }
      const document = structuredClone(current.document);
      document.entries[entryIndex].uncertainDispatch = uncertainDispatch;
      await writeJsonFileAtomic(this.target, document);
      return Object.freeze({ entry: structuredClone(document.entries[entryIndex]) });
    });
  }

  clearUnknownOutcome({
    sourceSeal, assetId, operationId, threadId, turnId, turnStatus
  }) {
    if (!['failed', 'interrupted'].includes(turnStatus)) {
      fail('PRODUCTION_NOTE_INVOCATION_OUTCOME_UNKNOWN',
        '制作说明 exact turn 未证明为失败或中断，禁止重新派发');
    }
    return this.clearSettledDispatch({
      sourceSeal, assetId, operationId, threadId, turnId, turnStatus
    });
  }

  clearSettledDispatch({
    sourceSeal, assetId, operationId, threadId = null, turnId = null, turnStatus, chargeFailure = false
  }) {
    const seal = validateSourceSeal(sourceSeal);
    if (typeof assetId !== 'string' || !assetId
      || !IDENTIFIER_PATTERN.test(operationId ?? '')) {
      fail('PRODUCTION_NOTE_DRAFT_INVALID', '制作说明 dispatch 核销目标无效');
    }
    if (!['completed_invalid', 'failed', 'interrupted', 'rejected'].includes(turnStatus)) {
      fail('PRODUCTION_NOTE_INVOCATION_OUTCOME_UNKNOWN',
        '制作说明 dispatch 没有可证明的终态，禁止重新派发');
    }
    const hasExactIdentity = IDENTIFIER_PATTERN.test(threadId ?? '')
      && IDENTIFIER_PATTERN.test(turnId ?? '');
    const hasNoIdentity = threadId === null && turnId === null;
    const hasRejectedThread = turnStatus === 'rejected' && IDENTIFIER_PATTERN.test(threadId ?? '') && turnId === null;
    if ((!hasExactIdentity && !hasNoIdentity && !hasRejectedThread)
      || (['failed', 'interrupted'].includes(turnStatus) && !hasExactIdentity)) {
      fail('PRODUCTION_NOTE_INVOCATION_OUTCOME_UNKNOWN',
        '制作说明 identityless dispatch 无法按该终态核销');
    }
    const expected = hasExactIdentity || hasRejectedThread
      ? [validateUncertainDispatch({
          operationId, status: 'outcome_unknown', threadId, turnId
        })]
      : turnStatus === 'rejected'
        ? ['dispatch_armed', 'outcome_unknown'].map(status => validateUncertainDispatch({
            operationId, status, threadId: null, turnId: null
          }))
        : [validateUncertainDispatch({
            operationId, status: 'dispatch_armed', threadId: null, turnId: null
          })];
    return this.#withLock(async () => {
      const current = await readDraftFile(this.target);
      if (current === null || !sameSourceSeal(current.document.sourceSeal, seal)) {
        fail('PRODUCTION_NOTE_DRAFT_SOURCE_MISMATCH', '制作说明草稿不属于当前审核通过队列');
      }
      const entryIndex = current.document.entries.findIndex((entry) => entry.assetId === assetId);
      const entry = entryIndex < 0 ? null : current.document.entries[entryIndex];
      if (entry === null) fail('PRODUCTION_NOTE_ASSET_NOT_FOUND', '制作说明目标草稿条目不存在');
      if (!entry.uncertainDispatch
        || !expected.some(candidate => JSON.stringify(entry.uncertainDispatch) === JSON.stringify(candidate))) {
        fail('PRODUCTION_NOTE_DRAFT_CONFLICT', '制作说明核销不属于当前 dispatch');
      }
      const document = structuredClone(current.document);
      delete document.entries[entryIndex].uncertainDispatch;
      if (chargeFailure) {
        const retry = entry.retryState ?? initialRetry();
        if (retry.failures >= retry.limit) fail('PRODUCTION_NOTE_RETRIES_EXHAUSTED', '制作说明失败预算已耗尽');
        document.entries[entryIndex].retryState = { ...retry, failures: retry.failures + 1 };
      }
      await writeJsonFileAtomic(this.target, document);
      return Object.freeze({ entry: structuredClone(document.entries[entryIndex]) });
    });
  }

  grantRetries({ sourceSeal, operationId }) {
    const seal = validateSourceSeal(sourceSeal);
    if (!IDENTIFIER_PATTERN.test(operationId ?? '')) fail('PRODUCTION_NOTE_DRAFT_INVALID', '制作说明继续操作编号无效');
    return this.#withLock(async () => {
      const current = await readDraftFile(this.target);
      if (!current || !sameSourceSeal(current.document.sourceSeal, seal)) fail('PRODUCTION_NOTE_DRAFT_SOURCE_MISMATCH', '制作说明继续操作来源不匹配');
      const document = structuredClone(current.document);
      for (const entry of document.entries) {
        const retry = entry.retryState;
        if (entry.completed || !retry || retry.failures < retry.limit || retry.grants.includes(operationId)) continue;
        entry.retryState = { ...retry, limit: retry.limit + 5, grants: [...retry.grants, operationId] };
      }
      await writeJsonFileAtomic(this.target, document);
    });
  }

  addProductionNotes({ sourceSeal, assetId, operationId = null, productionNotes }) {
    const seal = validateSourceSeal(sourceSeal);
    if (typeof assetId !== 'string' || !assetId
      || typeof productionNotes !== 'string' || !productionNotes.trim()) {
      fail('PRODUCTION_NOTE_DRAFT_INVALID', '制作说明草稿更新输入无效');
    }
    return this.#withLock(async () => {
      const current = await readDraftFile(this.target);
      if (current === null || !sameSourceSeal(current.document.sourceSeal, seal)) {
        fail('PRODUCTION_NOTE_DRAFT_SOURCE_MISMATCH', '制作说明草稿不属于当前审核通过队列');
      }
      const entryIndex = current.document.entries.findIndex((entry) => entry.assetId === assetId);
      const entry = entryIndex < 0 ? null : current.document.entries[entryIndex];
      if (entry === null) fail('PRODUCTION_NOTE_ASSET_NOT_FOUND', '制作说明目标草稿条目不存在');
      const normalizedNotes = productionNotes.replace(/\r\n?/gu, '\n').trim();
      if (normalizedNotes.length > MAX_PRODUCTION_NOTES_LENGTH) {
        fail('PRODUCTION_NOTE_DRAFT_INVALID', '制作说明草稿内容过长');
      }
      if (entry.completed) {
        if (entry.productionNotes !== normalizedNotes) {
          fail('PRODUCTION_NOTE_DRAFT_CONFLICT', '制作说明草稿已由另一个精确 turn 写入不同结果');
        }
        return Object.freeze({ entry: structuredClone(entry) });
      }
      if (entry.uncertainDispatch
        && (!IDENTIFIER_PATTERN.test(operationId ?? '')
          || entry.uncertainDispatch.operationId !== operationId)) {
        fail('PRODUCTION_NOTE_INVOCATION_OUTCOME_UNKNOWN',
          '制作说明结果不属于当前已持久化 dispatch');
      }
      if (entry.attemptCount < 1) {
        fail('PRODUCTION_NOTE_DRAFT_CONFLICT', '制作说明草稿完成前缺少尝试记录');
      }
      const document = structuredClone(current.document);
      document.entries[entryIndex] = {
        ...document.entries[entryIndex],
        productionNotes: normalizedNotes,
        completed: true
      };
      delete document.entries[entryIndex].uncertainDispatch;
      await writeJsonFileAtomic(this.target, document);
      return Object.freeze({ entry: structuredClone(document.entries[entryIndex]) });
    });
  }
}
