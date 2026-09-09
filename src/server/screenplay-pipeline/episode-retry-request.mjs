import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { publishJsonExclusive } from '../../../engine/scripts/lib/pipeline-runtime/lock-protocol.mjs';
import { fail, screenplayPipelinePaths } from './contracts.mjs';
import { episodeOperationIdIsValid } from './episode-extraction-contracts.mjs';
import { readEpisodeExtractionState, readEpisodeExtractionStates, transitionEpisodeDisposition,
  withEpisodeExtractionClaim, writeEpisodeExtractionState } from './episode-extraction-state.mjs';
import { readMergeBlocks } from './first-merge-block-state.mjs';
import { readBoundedImmutableJson } from './immutable-json-store-support.mjs';
import { readScreenplayRun } from './run-control.mjs';
import { withControlLock } from './run-control-state.mjs';

export const applyEpisodeDisposition = ({ projectRoot, document, episodeIndex, operationId, disposition }) =>
  withEpisodeExtractionClaim(projectRoot, episodeIndex, operationId, async () => {
    const state = await readEpisodeExtractionState(projectRoot, episodeIndex, document);
    if (!state) fail('EPISODE_FAILURE_NOT_FOUND', '该剧集没有可处置的失败状态');
    return writeEpisodeExtractionState(projectRoot,
      transitionEpisodeDisposition(state, { operationId, disposition }), document);
  });

export const requestEpisodeRetry = async ({ projectId, projectRoot, document, operationId }) => {
  if (!episodeOperationIdIsValid(operationId)) fail('INVALID_OPERATION_ID', 'operationId 格式无效');
  const path = join(screenplayPipelinePaths(projectRoot).coreferenceCandidates, '.episode-extractions',
    '.retry-requests', `${createHash('sha256').update(operationId).digest('hex')}.json`);
  return withControlLock(projectRoot, async () => {
    const blocks = await readMergeBlocks(projectRoot, document);
    const run = await readScreenplayRun(projectRoot, document, blocks);
    if (!['running', 'paused'].includes(run.lifecycle) || run.activeCalls.length || run.completionIntent) {
      fail('EPISODE_RETRY_BUSY', '当前调用尚未结束或任务已结束，不能增加提取重试');
    }
    let request;
    try { request = await readBoundedImmutableJson(path, { errorCode: 'EPISODE_RETRY_REQUEST_INVALID', label: '提取重试请求' }); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (request && (request.operationId !== operationId || request.sourceFingerprint !== document.sourceFingerprint
      || request.runId !== run.runId || !Array.isArray(request.episodeIndexes)
      || !request.episodeIndexes.every(index => document.episodes.some(episode => episode.episodeIndex === index)))) {
      fail('EPISODE_RETRY_REQUEST_INVALID', '提取重试请求与当前剧本或运行不一致');
    }
    if (!request) {
      const targets = (await readEpisodeExtractionStates(projectRoot, document)).filter(state => state.status === 'waiting_user_disposition');
      if (!targets.length) fail('EPISODE_DISPOSITION_NOT_READY', '没有等待继续重试的提取任务');
      for (const state of targets) transitionEpisodeDisposition(structuredClone(state), { operationId, disposition: 'retry' });
      request = { operationId, sourceFingerprint: document.sourceFingerprint, runId: run.runId,
        episodeIndexes: targets.map(state => state.episodeIndex) };
      // Bind the complete target set before changing any budget; replay after a crash
      // finishes this same request and cannot absorb a later, unrelated failure.
      await publishJsonExclusive(path, request);
    }
    const episodes = [];
    for (const episodeIndex of request.episodeIndexes) episodes.push(await withEpisodeExtractionClaim(projectRoot,
      episodeIndex, operationId, async () => {
        const current = await readEpisodeExtractionState(projectRoot, episodeIndex, document);
        if (!current) fail('EPISODE_FAILURE_NOT_FOUND', '重试请求引用的提取结果已缺失');
        return writeEpisodeExtractionState(projectRoot,
          transitionEpisodeDisposition(current, { operationId, disposition: 'retry' }), document);
      }));
    return Object.freeze({ projectId, episodes });
  });
};
