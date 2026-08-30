import { mkdir, readFile, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import {
  acquirePipelineLock,
  releasePipelineLock
} from '../../../engine/scripts/lib/pipeline-runtime/lock-protocol.mjs';
import { writeJsonFileAtomic } from '../storage/atomic-json-file.mjs';
import { fail, screenplayPipelinePaths } from './contracts.mjs';
import { episodeCandidateCategoryIsValid } from './episode-candidate-store.mjs';
import { EPISODE_CANDIDATE_CATEGORIES } from './episode-candidate-schema.mjs';

const stateRoot = (projectRoot) => join(
  screenplayPipelinePaths(projectRoot).coreferenceCandidates,
  '.episode-extractions'
);
const statePath = (projectRoot, episodeIndex) => join(
  stateRoot(projectRoot),
  `第${String(episodeIndex).padStart(4, '0')}集.json`
);
const claimPath = (projectRoot, episodeIndex) => join(
  stateRoot(projectRoot),
  '.claims',
  `第${String(episodeIndex).padStart(4, '0')}集.lock.json`
);
const OPERATION_ID = /^[A-Za-z0-9](?:[A-Za-z0-9._:-]{0,127})$/u;
const IDENTIFIER = /^[^\u0000-\u001f\u007f-\u009f]{1,512}$/u;
const STATUSES = new Set([
  'running', 'reconciling_outcome', 'succeeded', 'waiting_user_disposition',
  'failed_confirmed', 'cancelled'
]);
const CATEGORY_STATUSES = new Set(['pending', 'running', 'reconciling_outcome', 'succeeded', 'exhausted']);
const ATTEMPT_STATUSES = new Set(['failed', 'outcome_unknown', 'succeeded']);
const MERGE_READINESS = new Set([
  'not_ready', 'waiting_user_disposition', 'ready_with_candidates',
  'ready_as_failed_member', 'not_mergeable'
]);

const validFailure = (value) => value && typeof value === 'object' && !Array.isArray(value)
  && ['kind', 'code', 'message'].every((key) => typeof value[key] === 'string' && value[key])
  && ['retry_new_thread', 'retry_exhausted', 'reconcile_exact_turn'].includes(value.action);

const validateState = (value, document, expectedEpisodeIndex) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || value.protocolVersion !== 1
    || value.episodeIndex !== expectedEpisodeIndex
    || !document.episodes.some(({ episodeIndex }) => episodeIndex === expectedEpisodeIndex)
    || !OPERATION_ID.test(value.operationId ?? '')
    || value.sourceFingerprint !== document.sourceFingerprint
    || !STATUSES.has(value.status)
    || !MERGE_READINESS.has(value.mergeReadiness)
    || !Array.isArray(value.categories)
    || value.categories.length !== EPISODE_CANDIDATE_CATEGORIES.length
    || !Array.isArray(value.checkpoints)
    || !Array.isArray(value.candidates)
    || (value.disposition !== null && (
      !value.disposition || typeof value.disposition !== 'object'
      || !['cancel', 'continue_with_successful_episodes'].includes(value.disposition.kind)
      || !OPERATION_ID.test(value.disposition.operationId ?? '')
    ))) {
    fail('EPISODE_EXTRACTION_STATE_INVALID', '单集类别提取持久状态字段无效');
  }
  if ((value.status === 'waiting_user_disposition') !== (value.mergeReadiness === 'waiting_user_disposition')
    || (value.status === 'failed_confirmed') !== (value.mergeReadiness === 'ready_as_failed_member')
    || (value.status === 'cancelled') !== (value.mergeReadiness === 'not_mergeable')
    || (value.status === 'succeeded') !== (value.mergeReadiness === 'ready_with_candidates')
    || (['failed_confirmed', 'cancelled'].includes(value.status)) !== (value.disposition !== null)) {
    fail('EPISODE_EXTRACTION_STATE_INVALID', '单集失败处置与可归并状态不一致');
  }
  for (let offset = 0; offset < value.categories.length; offset += 1) {
    const category = value.categories[offset];
    if (!category || category.category !== EPISODE_CANDIDATE_CATEGORIES[offset]
      || !CATEGORY_STATUSES.has(category.status)
      || !Array.isArray(category.attempts)
      || category.attempts.length > 3
      || !Array.isArray(category.candidates)) {
      fail('EPISODE_EXTRACTION_STATE_INVALID', '单集类别提取持久状态类别无效');
    }
    const threadIds = new Set();
    for (let index = 0; index < category.attempts.length; index += 1) {
      const attempt = category.attempts[index];
      if (!attempt || attempt.attempt !== index + 1
        || !IDENTIFIER.test(attempt.threadId ?? '')
        || !IDENTIFIER.test(attempt.turnId ?? '')
        || threadIds.has(attempt.threadId)
        || !ATTEMPT_STATUSES.has(attempt.status)
        || (attempt.status === 'succeeded' ? attempt.failure !== null : !validFailure(attempt.failure))) {
        fail('EPISODE_EXTRACTION_STATE_INVALID', '单集类别 attempt 身份或结果无效');
      }
      threadIds.add(attempt.threadId);
    }
    if (category.status === 'succeeded' && (!category.checkpoint
      || category.attempts.at(-1)?.status !== 'succeeded'
      || !episodeCandidateCategoryIsValid({
        checkpoint: category.checkpoint,
        candidates: category.candidates,
        document,
        episodeIndex: value.episodeIndex,
        operationId: value.operationId,
        category: category.category
      }))) {
      fail('EPISODE_EXTRACTION_STATE_INVALID', '成功类别缺少可信 checkpoint');
    }
    if (category.status !== 'succeeded'
      && (category.checkpoint !== null || category.candidates.length > 0)) {
      fail('EPISODE_EXTRACTION_STATE_INVALID', '失败类别不得伪造成功 checkpoint');
    }
  }
  if (['succeeded', 'waiting_user_disposition', 'failed_confirmed', 'cancelled'].includes(value.status)) {
    const expectedCheckpoints = value.categories
      .filter(({ status }) => status === 'succeeded')
      .map(({ checkpoint }) => checkpoint);
    const expectedCandidates = value.categories.flatMap(({ candidates }) => candidates);
    if (JSON.stringify(value.checkpoints) !== JSON.stringify(expectedCheckpoints)
      || JSON.stringify(value.candidates) !== JSON.stringify(expectedCandidates)) {
      fail('EPISODE_EXTRACTION_STATE_INVALID', '单集聚合 checkpoint 或候选与类别状态不一致');
    }
  }
  return structuredClone(value);
};

export const createEpisodeExtractionState = ({ document, episodeIndex, operationId }) => ({
  protocolVersion: 1,
  status: 'running',
  operationId,
  episodeIndex,
  sourceFingerprint: document.sourceFingerprint,
  mergeReadiness: 'not_ready',
  disposition: null,
  categories: EPISODE_CANDIDATE_CATEGORIES.map((category) => ({
    category,
    status: 'pending',
    attempts: [],
    checkpoint: null,
    candidates: []
  })),
  checkpoints: [],
  candidates: []
});

export const readEpisodeExtractionState = async (projectRoot, episodeIndex, document) => {
  try {
    return validateState(
      JSON.parse(await readFile(statePath(projectRoot, episodeIndex), 'utf8')),
      document,
      episodeIndex
    );
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    if (error?.code === 'EPISODE_EXTRACTION_STATE_INVALID') throw error;
    fail('EPISODE_EXTRACTION_STATE_INVALID', '单集类别提取持久状态无法读取', error);
  }
};

export const readEpisodeExtractionStates = async (projectRoot, document) => {
  let names;
  try {
    names = await readdir(stateRoot(projectRoot));
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    fail('EPISODE_EXTRACTION_STATE_INVALID', '单集类别提取状态目录无法读取', error);
  }
  const indexes = names.map((name) => /^第([0-9]{4,})集\.json$/u.exec(name))
    .filter(Boolean)
    .map((match) => Number(match[1]))
    .sort((left, right) => left - right);
  const states = [];
  for (const episodeIndex of indexes) {
    states.push(await readEpisodeExtractionState(projectRoot, episodeIndex, document));
  }
  return states;
};

export const writeEpisodeExtractionState = async (projectRoot, value, document) => {
  const validated = validateState(value, document, value.episodeIndex);
  const target = statePath(projectRoot, value.episodeIndex);
  await mkdir(dirname(target), { recursive: true });
  await writeJsonFileAtomic(target, validated);
  return structuredClone(validated);
};

export const withEpisodeExtractionClaim = async (
  projectRoot,
  episodeIndex,
  operationId,
  operation
) => {
  if (!Number.isSafeInteger(episodeIndex) || episodeIndex < 1 || !OPERATION_ID.test(operationId ?? '')) {
    fail('INVALID_EPISODE_EXTRACTION_CLAIM', '单集类别提取 claim 身份无效');
  }
  let claim;
  const target = claimPath(projectRoot, episodeIndex);
  try {
    claim = await acquirePipelineLock(target, {
      kind: 'screenplay_episode_extraction',
      key: operationId,
      leaseMode: 'transient'
    });
  } catch (error) {
    if (error?.code === 'PIPELINE_LOCKED') {
      fail('EPISODE_EXTRACTION_OPERATION_CONFLICT', '该剧集正在执行不同或独立实例的 operation', error);
    }
    throw error;
  }
  try {
    return await operation();
  } finally {
    await releasePipelineLock(target, { token: claim.token });
  }
};
