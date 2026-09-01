import { lstat, readFile } from 'node:fs/promises';

import { screenplayStoragePaths } from '../../../engine/scripts/lib/project-storage-layout.mjs';

const MAX_LAZY_WINDOW_STATE_BYTES = 64 * 1024 * 1024;

const readLazyWindowJson = async (target, fail) => {
  const info = await lstat(target).catch((error) => {
    if (error?.code === 'ENOENT') return null;
    throw error;
  });
  if (info === null) return null;
  if (!info.isFile() || info.isSymbolicLink()
    || info.size < 1 || info.size > MAX_LAZY_WINDOW_STATE_BYTES) {
    fail('LAZY_SCOPE_STATE_INVALID', '懒加载窗口状态不是有界普通文件', { status: 409 });
  }
  try {
    return JSON.parse(await readFile(target, 'utf8'));
  } catch (error) {
    fail('LAZY_SCOPE_STATE_INVALID', '懒加载窗口状态不是有效 JSON', {
      status: 409, cause: error
    });
  }
};

const generationStateMatchesQueueItem = (state, item, batchConfirmedAt) => (
  state?.backend === 'builtin'
  && state?.builtinGenerationSession === batchConfirmedAt
  && state?.inputFingerprint === item?.inputFingerprint
  && state?.assetFingerprint === item?.assetFingerprint
  && state?.assetInputFingerprint === item?.assetInputFingerprint
);

const lazyWindowResult = (state, classificationFailed, item, batchConfirmedAt) => {
  if (classificationFailed) return 'classification_failed';
  if (!generationStateMatchesQueueItem(state, item, batchConfirmedAt)) return null;
  if (state?.status === 'classification_failed') return 'classification_failed';
  if (state?.status === 'completed') return 'generation_succeeded';
  if (state?.integrityState === 'integrity_blocked' || state?.status === 'integrity_blocked') {
    return 'integrity_blocked';
  }
  if (['quarantined', 'isolated'].includes(state?.status)) return 'quarantined';
  if (state?.status === 'cancelled') return 'cancelled';
  if (state?.status === 'failed' && state?.terminal === true) return 'generation_failed';
  if (state?.status === 'blocked' || state?.preparationState === 'protected_recovery') {
    return 'protected_recovery';
  }
  return null;
};

export const prepareLazyClassificationScope = async ({
  cacheRoot,
  frozen,
  selectClassificationScope,
  fail
}) => {
  const storage = screenplayStoragePaths(cacheRoot);
  const [previousQueue, previousProgress] = await Promise.all([
    readLazyWindowJson(storage.imageQueue, fail),
    readLazyWindowJson(storage.imageProgress, fail)
  ]);
  const activeScope = previousQueue?.version === 5
    && previousQueue?.builtinPromptBatch?.confirmedAt === frozen.batchConfirmedAt
    && previousQueue?.candidateSnapshot?.runId === frozen.runId
    && previousQueue.candidateSnapshot.batchFingerprint === frozen.batchFingerprint
    && previousQueue.candidateSnapshot.candidateFingerprint === frozen.candidateFingerprint
    && previousQueue?.activeScope?.candidateFingerprint === frozen.candidateFingerprint
    ? previousQueue.activeScope
    : null;
  let cursor = 0;
  let previousWindow = null;
  if (activeScope !== null) {
    if (activeScope.version !== 2
      || activeScope.batchConfirmedAt !== frozen.batchConfirmedAt
      || !Array.isArray(activeScope.itemKeys)
      || activeScope.itemKeys.length === 0
      || !Number.isSafeInteger(activeScope.cursor)
      || activeScope.cursor < 1
      || activeScope.cursor > frozen.candidates.length
      || activeScope.hasMore !== true
      || !Array.isArray(previousQueue.items)
      || !Array.isArray(previousQueue.classificationFailures)
      || !previousProgress?.items || typeof previousProgress.items !== 'object'
      || Array.isArray(previousProgress.items)) {
      fail('LAZY_SCOPE_STATE_INVALID', '现有懒加载窗口不能作为下一窗 authority', {
        status: 409
      });
    }
    const candidateIndexByKey = new Map(
      frozen.candidates.map((candidate, index) => [candidate.key, index])
    );
    const previousItemByKey = new Map();
    for (const item of previousQueue.items) {
      if (typeof item?.key !== 'string' || previousItemByKey.has(item.key)) {
        fail('LAZY_SCOPE_STATE_INVALID', '现有懒加载队列包含无效或重复资产身份', {
          status: 409
        });
      }
      previousItemByKey.set(item.key, item);
    }
    const firstIndex = candidateIndexByKey.get(activeScope.itemKeys[0]);
    if (!Number.isSafeInteger(firstIndex)) {
      fail('LAZY_SCOPE_STATE_INVALID', '现有懒加载窗口不属于冻结候选快照', { status: 409 });
    }
    let startCursor = firstIndex;
    if (frozen.completionPolicy === 'incremental') {
      while (startCursor > 0) {
        const candidate = frozen.candidates[startCursor - 1];
        if (!candidate.hasValidCurrentImage && candidate.integrityState !== 'integrity_blocked') break;
        startCursor -= 1;
      }
    }
    const activeScopeKeys = new Set(activeScope.itemKeys);
    const failureKeys = new Set();
    for (const failure of previousQueue.classificationFailures) {
      if (typeof failure?.key !== 'string'
        || !activeScopeKeys.has(failure.key)
        || failureKeys.has(failure.key)) {
        fail('LAZY_SCOPE_STATE_INVALID', '现有懒加载分类失败记录未绑定活动窗口', {
          status: 409
        });
      }
      failureKeys.add(failure.key);
    }
    const items = activeScope.itemKeys.map((key) => {
      const candidate = frozen.candidates[candidateIndexByKey.get(key)];
      const queueItem = previousItemByKey.get(key);
      if (!candidate || queueItem?.assetFingerprint !== candidate.assetFingerprint
        || queueItem?.assetInputFingerprint !== candidate.assetInputFingerprint) {
        fail('LAZY_SCOPE_STATE_INVALID', '现有懒加载窗口资产身份与冻结候选不一致', {
          status: 409
        });
      }
      return {
        key,
        result: lazyWindowResult(
          previousProgress.items[key],
          failureKeys.has(key),
          queueItem,
          frozen.batchConfirmedAt
        )
      };
    });
    if (items.some(({ result }) => result === null)) {
      fail('SCOPE_EXPANSION_NOT_READY', '上一懒加载窗口尚未全部终态，不能建立下一窗', {
        status: 409
      });
    }
    const candidateKeys = new Set(frozen.candidates.map(({ key }) => key));
    const successfulCount = Object.entries(previousProgress.items)
      .filter(([key, state]) => candidateKeys.has(key)
        && state?.status === 'completed'
        && generationStateMatchesQueueItem(
          state,
          previousItemByKey.get(key),
          frozen.batchConfirmedAt
        ))
      .length;
    previousWindow = {
      scope: { ...activeScope, version: 1 },
      startCursor,
      desiredState: 'running',
      targetSuccessCount: frozen.generationLimit === 0 ? null : frozen.generationLimit,
      successfulCount,
      items
    };
    cursor = activeScope.cursor;
  }
  const classificationScope = selectClassificationScope({
    scopeVersion: 1,
    batchConfirmedAt: frozen.batchConfirmedAt,
    completionPolicy: frozen.completionPolicy,
    generationLimit: frozen.generationLimit,
    analysisConcurrency: frozen.analysisConcurrency,
    cursor,
    candidates: frozen.candidates,
    previousWindow
  });
  if (classificationScope.candidateFingerprint !== frozen.candidateFingerprint) {
    fail(
      'FROZEN_CANDIDATE_SNAPSHOT_MISMATCH',
      '分类窗口与冻结候选指纹不一致',
      { status: 409 }
    );
  }
  return Object.freeze({
    classificationScope,
    candidateSnapshotReference: Object.freeze({
      version: 1,
      runId: frozen.runId,
      batchConfirmedAt: frozen.batchConfirmedAt,
      batchFingerprint: frozen.batchFingerprint,
      candidateFingerprint: frozen.candidateFingerprint,
      scopeStartCursor: cursor
    })
  });
};
