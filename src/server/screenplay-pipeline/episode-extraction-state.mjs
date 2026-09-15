import { mkdir, readFile, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import {
  acquirePipelineLock,
  releasePipelineLock
} from '../../../engine/scripts/lib/pipeline-runtime/lock-protocol.mjs';
import { writeJsonFileAtomic } from '../storage/atomic-json-file.mjs';
import { fail, screenplayPipelinePaths } from './contracts.mjs';
import { episodeCandidateCategoryIsValid } from './episode-candidate-store.mjs';
import { CURRENT_EPISODE_SCHEMA_VERSION, episodeExtractionTasks } from './episode-candidate-schema.mjs';
import { episodeOperationIdIsValid } from './episode-extraction-contracts.mjs';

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
const IDENTIFIER = /^[^\u0000-\u001f\u007f-\u009f]{1,512}$/u;
const STATUSES = new Set([
  'running', 'reconciling_outcome', 'succeeded', 'waiting_retry'
]);
const CATEGORY_STATUSES = new Set(['pending', 'running', 'reconciling_outcome', 'succeeded', 'exhausted']);
const ATTEMPT_STATUSES = new Set(['running', 'failed', 'outcome_unknown', 'succeeded']);

const validFailure = (value) => value && typeof value === 'object' && !Array.isArray(value)
  && ['kind', 'code', 'message'].every((key) => typeof value[key] === 'string' && value[key])
  && ['retry_new_thread', 'retry_exhausted', 'reconcile_exact_turn'].includes(value.action);

const validateState = (value, document, expectedEpisodeIndex) => {
  const tasks = episodeExtractionTasks();
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || value.protocolVersion !== 4
    || value.schemaVersion !== CURRENT_EPISODE_SCHEMA_VERSION
    || value.executionMode !== 'category_lanes_v1'
    || value.episodeIndex !== expectedEpisodeIndex
    || !document.episodes.some(({ episodeIndex }) => episodeIndex === expectedEpisodeIndex)
    || !episodeOperationIdIsValid(value.operationId)
    || value.sourceFingerprint !== document.sourceFingerprint
    || !STATUSES.has(value.status)
    || !Array.isArray(value.categories)
    || value.categories.length !== tasks.length
    || !Array.isArray(value.checkpoints)
    || !Array.isArray(value.candidates)
    || !Array.isArray(value.retryRequests)
    || !value.retryRequests.every(episodeOperationIdIsValid)
    || new Set(value.retryRequests).size !== value.retryRequests.length
    || !value.session || typeof value.session !== 'object' || Array.isArray(value.session)
    || Object.keys(value.session).length !== 1
    || !value.session.requests || typeof value.session.requests !== 'object'
    || Array.isArray(value.session.requests)) {
    fail('EPISODE_EXTRACTION_STATE_INVALID', '单集类别提取持久状态字段无效');
  }
  for (let offset = 0; offset < value.categories.length; offset += 1) {
    const category = value.categories[offset];
    if (!category || category.category !== tasks[offset]
      || !CATEGORY_STATUSES.has(category.status)
      || !Array.isArray(category.attempts)
      || !Array.isArray(category.candidates)) {
      fail('EPISODE_EXTRACTION_STATE_INVALID', '单集类别提取持久状态类别无效');
    }
    const threadIds = new Set();
    for (let index = 0; index < category.attempts.length; index += 1) {
      const attempt = category.attempts[index];
      if (!attempt || attempt.attempt !== index + 1
        || !IDENTIFIER.test(attempt.threadId ?? '')
        || !IDENTIFIER.test(attempt.turnId ?? '')
        || threadIds.has(`${attempt.threadId}\0${attempt.turnId}`)
        || !ATTEMPT_STATUSES.has(attempt.status)
        || (['running', 'succeeded'].includes(attempt.status)
          ? attempt.failure !== null
          : !validFailure(attempt.failure))) {
        fail('EPISODE_EXTRACTION_STATE_INVALID', '单集类别 attempt 身份或结果无效');
      }
      threadIds.add(`${attempt.threadId}\0${attempt.turnId}`);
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
  if (['succeeded', 'waiting_retry'].includes(value.status)) {
    const expectedCheckpoints = value.categories
      .filter(({ status }) => status === 'succeeded')
      .map(({ checkpoint }) => checkpoint);
    const expectedCandidates = value.categories.flatMap(({ candidates }) => candidates);
    if (JSON.stringify(value.checkpoints) !== JSON.stringify(expectedCheckpoints)
      || JSON.stringify(value.candidates) !== JSON.stringify(expectedCandidates)) {
      fail('EPISODE_EXTRACTION_STATE_INVALID', '单集聚合 checkpoint 或候选与类别状态不一致');
    }
  }
  if (value.categories.some(category => !Number.isSafeInteger(category.executionFailures) || category.executionFailures < 0
      || !Number.isSafeInteger(category.failureLimit) || category.failureLimit < 1
      || category.checkpoint && !category.checkpoint.schemaId.endsWith(`/v${CURRENT_EPISODE_SCHEMA_VERSION}`))) {
    fail('EPISODE_EXTRACTION_STATE_INVALID', '单集分类执行状态或重试预算无效');
  }
  return structuredClone(value);
};

export const createEpisodeExtractionState = ({ document, episodeIndex, operationId }) => ({
  protocolVersion: 4,
  schemaVersion: CURRENT_EPISODE_SCHEMA_VERSION,
  executionMode: 'category_lanes_v1',
  session: { requests: {} },
  retryRequests: [],
  lastFailure: null,
  status: 'running',
  operationId,
  episodeIndex,
  sourceFingerprint: document.sourceFingerprint,
  categories: episodeExtractionTasks().map((category) => ({
    category,
    status: 'pending',
    attempts: [],
    checkpoint: null,
    candidates: [],
    executionFailures: 0,
    failureLimit: 6,
    instruction: null,
    response: null
  })),
  checkpoints: [],
  candidates: []
});

export const transitionEpisodeAggregateState = (value, { status }) => {
  value.status = status;
  value.checkpoints = value.categories
    .filter(({ status: categoryStatus }) => categoryStatus === 'succeeded')
    .map(({ checkpoint }) => checkpoint);
  value.candidates = value.categories.flatMap(({ candidates }) => candidates);
  return value;
};

export const transitionReconciledAttemptFailure = (value, { category, failure }) => {
  const categoryState = value.categories.find((item) => item.category === category);
  const attempt = categoryState.attempts.at(-1);
  attempt.status = 'failed';
  attempt.failure = {
    ...failure,
    action: attempt.attempt >= 3 ? 'retry_exhausted' : 'retry_new_thread'
  };
  categoryState.status = attempt.attempt >= 3 ? 'exhausted' : 'pending';
  value.status = 'running';
  return value;
};

export const transitionCategoryRetry = (value, { operationId }) => {
  if (!episodeOperationIdIsValid(operationId)) fail('INVALID_OPERATION_ID', 'operationId 格式无效');
  if (value.retryRequests.includes(operationId)) return value;
  if (value.status !== 'waiting_retry') {
    fail('EPISODE_DISPOSITION_NOT_READY', '该剧集尚未耗尽重试，不能提前增加重试次数');
  }
  for (const category of value.categories.filter(category => category.status !== 'succeeded' || category.instruction)) {
    category.failureLimit = category.executionFailures + 1;
    if (category.status === 'exhausted') category.status = 'pending';
  }
  value.retryRequests.push(operationId);
  return transitionEpisodeAggregateState(value, { status: 'running' });
};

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
  if (!Number.isSafeInteger(episodeIndex) || episodeIndex < 1
    || !episodeOperationIdIsValid(operationId)) {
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
