import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { publishJsonExclusive } from '../../../engine/scripts/lib/pipeline-runtime/lock-protocol.mjs';
import { fail, screenplayPipelinePaths } from './contracts.mjs';
import { episodeOperationIdIsValid } from './episode-extraction-contracts.mjs';
import {
  readEpisodeExtractionState,
  readEpisodeExtractionStates,
  transitionCategoryRetry,
  withEpisodeExtractionClaim,
  writeEpisodeExtractionState
} from './episode-extraction-state.mjs';
import { readBoundedImmutableJson } from './immutable-json-store-support.mjs';
import { readScreenplayRun } from './run-control.mjs';
import { withControlLock } from './run-control-state.mjs';

export const requestCategoryRetry = async ({ projectId, projectRoot, document, operationId }) => {
  if (!episodeOperationIdIsValid(operationId)) fail('INVALID_OPERATION_ID', 'operationId 格式无效');
  const path = join(screenplayPipelinePaths(projectRoot).coreferenceCandidates, '.episode-extractions',
    '.retry-requests', `${createHash('sha256').update(operationId).digest('hex')}.json`);
  return withControlLock(projectRoot, async () => {
    const run = await readScreenplayRun(projectRoot, document, []);
    if (!['running', 'paused'].includes(run.lifecycle) || run.activeCalls.length || run.completionIntent) {
      fail('CATEGORY_RETRY_BUSY', '当前调用尚未结束或任务已结束，不能增加分类重试');
    }
    let request;
    try {
      request = await readBoundedImmutableJson(path, {
        errorCode: 'CATEGORY_RETRY_REQUEST_INVALID', label: '分类重试请求'
      });
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (request && (request.operationId !== operationId
      || request.sourceFingerprint !== document.sourceFingerprint
      || request.runId !== run.runId
      || !Array.isArray(request.episodeIndexes)
      || !request.episodeIndexes.every(index => document.episodes.some(
        episode => episode.episodeIndex === index
      )))) {
      fail('CATEGORY_RETRY_REQUEST_INVALID', '分类重试请求与当前剧本或运行不一致');
    }
    if (!request) {
      const targets = (await readEpisodeExtractionStates(projectRoot, document)).filter(
        state => state.status === 'waiting_retry'
      );
      if (!targets.length) fail('CATEGORY_RETRY_NOT_READY', '没有等待继续重试的分类任务');
      for (const state of targets) {
        transitionCategoryRetry(structuredClone(state), { operationId });
      }
      request = {
        operationId,
        sourceFingerprint: document.sourceFingerprint,
        runId: run.runId,
        episodeIndexes: targets.map(state => state.episodeIndex)
      };
      await publishJsonExclusive(path, request);
    }
    const episodes = [];
    for (const episodeIndex of request.episodeIndexes) {
      episodes.push(await withEpisodeExtractionClaim(projectRoot, episodeIndex, operationId, async () => {
        const current = await readEpisodeExtractionState(projectRoot, episodeIndex, document);
        if (!current) fail('CATEGORY_FAILURE_NOT_FOUND', '重试请求引用的分类结果已缺失');
        return writeEpisodeExtractionState(
          projectRoot,
          transitionCategoryRetry(current, { operationId }),
          document
        );
      }));
    }
    return Object.freeze({ projectId, episodes });
  });
};
