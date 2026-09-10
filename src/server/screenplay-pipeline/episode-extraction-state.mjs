import { mkdir, readFile, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import {
  acquirePipelineLock,
  releasePipelineLock
} from '../../../engine/scripts/lib/pipeline-runtime/lock-protocol.mjs';
import { writeJsonFileAtomic } from '../storage/atomic-json-file.mjs';
import { fail, screenplayPipelinePaths } from './contracts.mjs';
import { episodeCandidateCategoryIsValid } from './episode-candidate-store.mjs';
import { episodeExtractionTasks, jsonSha256 } from './episode-candidate-schema.mjs';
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
  'running', 'reconciling_outcome', 'succeeded', 'waiting_user_disposition',
  'failed_confirmed', 'cancelled'
]);
const CATEGORY_STATUSES = new Set(['pending', 'running', 'reconciling_outcome', 'succeeded', 'exhausted']);
const ATTEMPT_STATUSES = new Set(['running', 'failed', 'outcome_unknown', 'succeeded']);
const MERGE_READINESS = new Set([
  'not_ready', 'waiting_user_disposition', 'ready_with_candidates',
  'ready_as_failed_member', 'not_mergeable'
]);

const validFailure = (value) => value && typeof value === 'object' && !Array.isArray(value)
  && ['kind', 'code', 'message'].every((key) => typeof value[key] === 'string' && value[key])
  && ['retry_new_thread', 'retry_exhausted', 'reconcile_exact_turn'].includes(value.action);

const validReceiptRevalidation = (category, state) => {
  const proof = category.receiptRevalidation, attempt = category.attempts.at(-1), response = category.response;
  return state.protocolVersion === 4 && state.repairId && proof?.protocolVersion === 1
    && (proof.repairId === state.repairId || category.retainedReceipt === true && /^[a-f0-9]{64}$/u.test(proof.repairId ?? ''))
    && attempt?.status === 'failed' && attempt.failure?.code === 'EPISODE_AGENT_OUTPUT_INVALID' && category.executionFailures >= 1
    && proof.failedAttemptSha256 === jsonSha256(attempt) && proof.category === category.category
    && proof.threadId === attempt.threadId && proof.turnId === attempt.turnId
    && response?.threadId === proof.threadId && response?.turnId === proof.turnId
    && /^[a-f0-9]{64}$/u.test(proof.rawOutputSha256 ?? '') && response.rawOutputSha256 === proof.rawOutputSha256
    && proof.outputSha256 === jsonSha256(response.output) && proof.promptSha256 === response.promptSha256
    && proof.promptSha256 === category.checkpoint?.promptSha256
    && (category.retainedReceipt === true || proof.promptSha256 === state.session?.ruleFingerprints?.tasks?.[category.category]);
};

export const validateEpisodeExtractionState = (value, document, expectedEpisodeIndex) => {
  const native = value?.protocolVersion === 4;
  const tasks = episodeExtractionTasks(native ? 10 : value?.protocolVersion === 3 ? 9 : value?.protocolVersion === 2 ? 8 : 7);
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || ![1, 2, 3, 4].includes(value.protocolVersion)
    || value.episodeIndex !== expectedEpisodeIndex
    || !document.episodes.some(({ episodeIndex }) => episodeIndex === expectedEpisodeIndex)
    || !episodeOperationIdIsValid(value.operationId)
    || value.sourceFingerprint !== document.sourceFingerprint
    || !STATUSES.has(value.status)
    || !MERGE_READINESS.has(value.mergeReadiness)
    || !Array.isArray(value.categories)
    || value.categories.length !== tasks.length
    || !Array.isArray(value.checkpoints)
    || !Array.isArray(value.candidates)
    || (value.disposition !== null && (
      !value.disposition || typeof value.disposition !== 'object'
      || !['cancel', 'continue_with_successful_episodes'].includes(value.disposition.kind)
      || !episodeOperationIdIsValid(value.disposition.operationId)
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
    if (!category || category.category !== tasks[offset]
      || !CATEGORY_STATUSES.has(category.status)
      || !Array.isArray(category.attempts)
      || (!native && category.attempts.length > 4)
      || !Array.isArray(category.candidates)) {
      fail('EPISODE_EXTRACTION_STATE_INVALID', '单集类别提取持久状态类别无效');
    }
    const threadIds = new Set();
    for (let index = 0; index < category.attempts.length; index += 1) {
      const attempt = category.attempts[index];
      if (!attempt || attempt.attempt !== index + 1
        || !IDENTIFIER.test(attempt.threadId ?? '')
        || !IDENTIFIER.test(attempt.turnId ?? '')
        || threadIds.has(native ? `${attempt.threadId}\0${attempt.turnId}` : attempt.threadId)
        || !ATTEMPT_STATUSES.has(attempt.status)
        || (['running', 'succeeded'].includes(attempt.status)
          ? attempt.failure !== null
          : !validFailure(attempt.failure))) {
        fail('EPISODE_EXTRACTION_STATE_INVALID', '单集类别 attempt 身份或结果无效');
      }
      threadIds.add(native ? `${attempt.threadId}\0${attempt.turnId}` : attempt.threadId);
    }
    if (category.status === 'succeeded' && (!category.checkpoint
      || category.attempts.at(-1)?.status !== 'succeeded' && !validReceiptRevalidation(category, value)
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
  if (native) {
    if (![10, 11, 12, 13].includes(value.schemaVersion)
      || (value.manualRetry !== undefined && typeof value.manualRetry !== 'boolean')
      || !Number.isSafeInteger(value.semanticReworkLimit ?? 2) || (value.semanticReworkLimit ?? 2) < (value.manualRetry ? 0 : 2)
      || !Number.isSafeInteger(value.semanticReworkRounds) || value.semanticReworkRounds < 0
      || value.semanticReworkRounds > (value.semanticReworkLimit ?? 2)
      || !Number.isSafeInteger(value.parentFailures) || value.parentFailures < 0
      || !Number.isSafeInteger(value.parentFailureLimit) || value.parentFailureLimit < (value.manualRetry ? 1 : 6)
      || !Array.isArray(value.retryRequests) || !value.retryRequests.every(episodeOperationIdIsValid)
      || new Set(value.retryRequests).size !== value.retryRequests.length
      || !value.session || (value.session.parentThreadId !== null && !IDENTIFIER.test(value.session.parentThreadId))
      || !Array.isArray(value.session.turns) || !Array.isArray(value.session.children)
      || typeof value.reviewPending !== 'boolean'
      || value.categories.some(category => !Number.isSafeInteger(category.executionFailures) || category.executionFailures < 0
        || !Number.isSafeInteger(category.failureLimit) || category.failureLimit < (value.manualRetry ? 1 : 6)
        || category.checkpoint && !category.checkpoint.schemaId.endsWith(`/v${value.schemaVersion}`))) {
      fail('EPISODE_EXTRACTION_STATE_INVALID', '原生单集执行状态或重试预算无效');
    }
    for (const entry of [...value.session.turns, ...value.session.children.flatMap(child => child.turns)]) {
      if (!IDENTIFIER.test(entry.threadId ?? '') || !IDENTIFIER.test(entry.turnId ?? '')
        || !['inProgress', 'completed', 'failed', 'interrupted'].includes(entry.status)) {
        fail('EPISODE_EXTRACTION_STATE_INVALID', '原生单集会话轮次记录无效');
      }
    }
  }
  return structuredClone(value);
};

export const createEpisodeExtractionState = ({ document, episodeIndex, operationId, schemaVersion = 7 }) => ({
  protocolVersion: schemaVersion >= 10 ? 4 : schemaVersion >= 9 ? 3 : schemaVersion >= 8 ? 2 : 1,
  ...(schemaVersion >= 10 ? { schemaVersion, session: { parentThreadId: null, turns: [], children: [] },
    semanticReworkRounds: 0, semanticReworkLimit: 2, parentFailures: 0, parentFailureLimit: 6, retryRequests: [], reviewPending: true, lastFailure: null } : {}),
  status: 'running',
  operationId,
  episodeIndex,
  sourceFingerprint: document.sourceFingerprint,
  mergeReadiness: 'not_ready',
  disposition: null,
  categories: episodeExtractionTasks(schemaVersion).map((category) => ({
    category,
    status: 'pending',
    attempts: [],
    checkpoint: null,
    candidates: [],
    ...(schemaVersion >= 10 ? { executionFailures: 0, failureLimit: 6, instruction: null, response: null } : {})
  })),
  checkpoints: [],
  candidates: []
});

export const transitionEpisodeAggregateState = (value, { status, mergeReadiness }) => {
  value.status = status;
  value.mergeReadiness = mergeReadiness;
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

export const transitionEpisodeDisposition = (value, { operationId, disposition }) => {
  if (!episodeOperationIdIsValid(operationId)) fail('INVALID_OPERATION_ID', 'operationId 格式无效');
  if (value.protocolVersion === 4 && disposition === 'retry') {
    if (value.retryRequests.includes(operationId)) return value;
    if (value.status !== 'waiting_user_disposition') {
      fail('EPISODE_DISPOSITION_NOT_READY', '该剧集尚未耗尽重试，不能提前增加重试次数');
    }
    if (value.lastFailure?.code === 'EPISODE_SEMANTIC_REWORK_EXHAUSTED') {
      value.semanticReworkLimit = value.semanticReworkRounds + 1;
      // This schedules the single user-requested round. Cumulative history and
      // the operation receipt remain intact across pauses and duplicate requests.
      value.semanticReworkRounds += 1;
    }
    value.manualRetry = true;
    for (const category of value.categories.filter(category => category.status !== 'succeeded' || category.instruction)) {
      category.failureLimit = category.executionFailures + 1;
      if (category.status === 'exhausted') category.status = 'pending';
    }
    value.parentFailureLimit = value.parentFailures + 1;
    value.retryRequests.push(operationId);
    value.reviewPending = true;
    return transitionEpisodeAggregateState(value, { status: 'running', mergeReadiness: 'not_ready' });
  }
  if (value.protocolVersion === 4 && disposition !== 'cancel') {
    fail('INVALID_EPISODE_DISPOSITION', '当前提取失败仅支持继续重试或取消');
  }
  if (value.disposition !== null) {
    if (value.disposition.operationId === operationId
      && value.disposition.kind === disposition) return value;
    fail('EPISODE_DISPOSITION_OPERATION_CONFLICT',
      '该剧集失败已经由不同 disposition operation 处置');
  }
  if (value.status !== 'waiting_user_disposition') {
    fail('EPISODE_DISPOSITION_NOT_READY', '该剧集尚未耗尽重试，不能提前处置失败');
  }
  value.disposition = { kind: disposition, operationId };
  return transitionEpisodeAggregateState(value, disposition === 'cancel'
    ? { status: 'cancelled', mergeReadiness: 'not_mergeable' }
    : { status: 'failed_confirmed', mergeReadiness: 'ready_as_failed_member' });
};

export const readEpisodeExtractionState = async (projectRoot, episodeIndex, document) => {
  try {
    const value = JSON.parse(await readFile(statePath(projectRoot, episodeIndex), 'utf8'));
    if (value?.protocolVersion === 4) value.schemaVersion ??= 10;
    // Preserve the first native journal's execution counts when upgrading it.
    if (value?.protocolVersion === 4 && Number.isSafeInteger(value.failureLimit)) {
      value.parentFailureLimit ??= value.failureLimit;
      value.retryRequests ??= [];
      for (const category of value.categories ?? []) category.failureLimit ??= value.failureLimit;
      delete value.failureLimit;
    }
    return validateEpisodeExtractionState(
      value,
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
  const validated = validateEpisodeExtractionState(value, document, value.episodeIndex);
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
