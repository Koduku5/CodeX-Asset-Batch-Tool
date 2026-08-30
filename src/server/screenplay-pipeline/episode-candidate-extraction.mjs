import Ajv2020 from 'ajv/dist/2020.js';

import { fail } from './contracts.mjs';
import {
  EPISODE_CANDIDATE_CATEGORIES,
  EPISODE_CANDIDATE_CATEGORY_TOKENS,
  EPISODE_CANDIDATE_TEMPLATE_REVISION,
  episodeCandidateInputFingerprint,
  episodeCandidateOutputSchema,
  jsonSha256
} from './episode-candidate-schema.mjs';
import {
  readEpisodeCandidateResult,
  writeEpisodeCandidateResult
} from './episode-candidate-store.mjs';
import {
  createEpisodeExtractionState,
  readEpisodeExtractionState,
  writeEpisodeExtractionState
} from './episode-extraction-state.mjs';

const OPERATION_ID = /^[A-Za-z0-9](?:[A-Za-z0-9._:-]{0,127})$/u;
const compareText = (left, right) => left < right ? -1 : left > right ? 1 : 0;
const sourceSlice = (text, startByte, endByte) => new TextDecoder('utf-8', { fatal: true })
  .decode(Buffer.from(text, 'utf8').subarray(startByte, endByte));

const canonicalEvidence = (evidence, episode, normalizedText) => {
  const scene = episode.scenes.find(({ sceneIndex }) => sceneIndex === evidence.sceneIndex);
  if (!scene
    || evidence.startByte < scene.sourceSpan.startByte
    || evidence.endByte > scene.sourceSpan.endByte
    || evidence.startByte >= evidence.endByte) {
    fail('EPISODE_CANDIDATE_EVIDENCE_INVALID', '候选证据越出所选剧集场景范围');
  }
  let actualText;
  try {
    actualText = sourceSlice(normalizedText, evidence.startByte, evidence.endByte);
  } catch (error) {
    fail('EPISODE_CANDIDATE_EVIDENCE_INVALID', '候选证据跨度未对齐 UTF-8 原文边界', error);
  }
  if (actualText !== evidence.text) {
    fail('EPISODE_CANDIDATE_EVIDENCE_INVALID', '候选证据文本与冻结原文跨度不一致');
  }
  return Object.freeze({
    sceneIndex: scene.sceneIndex,
    sourceSpan: Object.freeze({ startByte: evidence.startByte, endByte: evidence.endByte }),
    text: actualText
  });
};

const canonicalCandidates = ({ output, category, episode, document }) => {
  const grouped = new Map();
  for (const candidate of output.candidates) {
    const proposedName = candidate.proposedName.trim();
    const visualForm = candidate.visualForm.trim();
    const key = `${proposedName}\0${visualForm}`;
    const group = grouped.get(key) ?? { proposedName, visualForm, evidence: new Map() };
    for (const rawEvidence of candidate.evidence) {
      const evidence = canonicalEvidence(rawEvidence, episode, document.normalizedText);
      group.evidence.set(
        `${evidence.sceneIndex}:${evidence.sourceSpan.startByte}:${evidence.sourceSpan.endByte}`,
        evidence
      );
    }
    grouped.set(key, group);
  }
  const ordered = [...grouped.values()].map((candidate) => ({
    ...candidate,
    evidence: [...candidate.evidence.values()].sort((left, right) => (
      left.sourceSpan.startByte - right.sourceSpan.startByte
      || left.sourceSpan.endByte - right.sourceSpan.endByte
      || left.sceneIndex - right.sceneIndex
    ))
  })).sort((left, right) => (
    left.evidence[0].sourceSpan.startByte - right.evidence[0].sourceSpan.startByte
    || compareText(left.proposedName, right.proposedName)
    || compareText(left.visualForm, right.visualForm)
  ));
  return ordered.map((candidate, offset) => Object.freeze({
    candidateId: `CAND-EP${String(episode.episodeIndex).padStart(4, '0')}-${EPISODE_CANDIDATE_CATEGORY_TOKENS[category]}-${String(offset + 1).padStart(4, '0')}`,
    episodeIndex: episode.episodeIndex,
    category,
    proposedName: candidate.proposedName,
    visualForm: candidate.visualForm,
    sourceFingerprint: document.sourceFingerprint,
    sourceOrder: offset + 1,
    evidence: candidate.evidence
  }));
};

const attemptIdentity = (value, category) => {
  const valid = (identity) => typeof identity === 'string' && identity.length > 0
    && identity.length <= 512 && !/[\u0000-\u001f\u007f-\u009f]/u.test(identity);
  if (!valid(value?.threadId) || !valid(value?.turnId)) {
    fail('EPISODE_CATEGORY_IDENTITY_INVALID', `单集 ${category} attempt 缺少 exact thread/turn`);
  }
  return { threadId: value.threadId, turnId: value.turnId };
};

const runCategory = async ({
  runCategoryTurn, operationId, document, episode, category, attempt
}) => {
  const outputSchema = episodeCandidateOutputSchema({
    episodeIndex: episode.episodeIndex,
    category,
    sourceFingerprint: document.sourceFingerprint
  });
  const schemaId = outputSchema.$id;
  const schemaSha256 = jsonSha256(outputSchema);
  const inputFingerprint = episodeCandidateInputFingerprint({
    sourceFingerprint: document.sourceFingerprint,
    episode,
    category,
    normalizedText: document.normalizedText
  });
  let response;
  try {
    response = await runCategoryTurn(Object.freeze({
      operationId,
      attempt,
      episodeIndex: episode.episodeIndex,
      category,
      sourceFingerprint: document.sourceFingerprint,
      episode: Object.freeze({
        originalLabel: episode.originalLabel,
        sourceSpan: structuredClone(episode.sourceSpan),
        scenes: structuredClone(episode.scenes),
        text: sourceSlice(document.normalizedText, episode.sourceSpan.startByte, episode.sourceSpan.endByte)
      }),
      outputSchema,
      schemaId,
      schemaSha256,
      templateRevision: EPISODE_CANDIDATE_TEMPLATE_REVISION,
      inputFingerprint
    }));
  } catch (error) {
    const identity = attemptIdentity(error, category);
    const failure = new Error(`单集 ${category} 候选提取失败`, { cause: error });
    failure.code = error?.code ?? 'EPISODE_CATEGORY_EXTRACTION_FAILED';
    failure.failureKind = error?.outcomeUnknown === true
      ? 'outcome_unknown'
      : error?.code === 'APP_SERVER_REQUEST_TIMEOUT' ? 'timeout' : 'boundary';
    failure.outcomeUnknown = error?.outcomeUnknown === true;
    Object.assign(failure, identity);
    throw failure;
  }
  const identity = attemptIdentity(response, category);
  let candidates;
  try {
    if (!response || typeof response !== 'object' || Array.isArray(response)
      || !Object.hasOwn(response, 'output') || !Array.isArray(response.toolCalls)) {
      fail('EPISODE_AGENT_RESPONSE_INVALID', `单集 ${category} Agent 响应结构无效`);
    }
    if (response.toolCalls.length > 0) {
      fail('EPISODE_AGENT_TOOL_CALL_REJECTED', `单集 ${category} Agent 不得调用工具`);
    }
    const validate = new Ajv2020({ allErrors: true, coerceTypes: false, useDefaults: false,
      removeAdditional: false, strict: true }).compile(outputSchema);
    if (!validate(response.output)) {
      fail('EPISODE_AGENT_OUTPUT_INVALID', `单集 ${category} Agent 输出不符合严格 schema`);
    }
    candidates = canonicalCandidates({
      output: response.output,
      category,
      episode,
      document
    });
  } catch (error) {
    error.failureKind = error.code === 'EPISODE_CANDIDATE_EVIDENCE_INVALID'
      ? 'semantic'
      : 'structure';
    Object.assign(error, identity);
    throw error;
  }
  return Object.freeze({
    ...identity,
    checkpoint: Object.freeze({
      category,
      status: 'succeeded',
      operationId,
      sourceFingerprint: document.sourceFingerprint,
      candidateCount: candidates.length,
      schemaId,
      schemaSha256,
      templateRevision: EPISODE_CANDIDATE_TEMPLATE_REVISION,
      inputFingerprint
    }),
    candidates
  });
};

export const extractEpisodeCandidates = async ({
  projectRoot, document, episodeIndex, operationId, runCategoryTurn, reconcileCategoryTurn,
  recoverOnly = false
}) => {
  if (!Number.isSafeInteger(episodeIndex) || episodeIndex < 1) {
    fail('INVALID_EPISODE_INDEX', 'episodeIndex 必须是从 1 开始的内部剧集索引');
  }
  if (typeof operationId !== 'string' || !OPERATION_ID.test(operationId)) {
    fail('INVALID_OPERATION_ID', 'operationId 格式无效');
  }
  if (document.phase !== 'frozen') {
    fail('SCREENPLAY_SOURCE_NOT_FROZEN', '开始单集候选提取前必须冻结剧本来源');
  }
  const episode = document.episodes.find((item) => item.episodeIndex === episodeIndex);
  if (!episode) fail('EPISODE_NOT_FOUND', '内部 episodeIndex 不存在于规范化剧本');
  let state = await readEpisodeExtractionState(projectRoot, episodeIndex, document);
  if (state && state.operationId !== operationId) {
    fail('EPISODE_EXTRACTION_OPERATION_CONFLICT', '该剧集已有不同 operation 的候选提取状态');
  }
  const existing = await readEpisodeCandidateResult(projectRoot, episodeIndex, document);
  if (existing) {
    if (existing.operationId === operationId
      && existing.sourceFingerprint === document.sourceFingerprint) {
      if (state && state.status !== 'succeeded') {
        const categoriesSucceeded = state.categories.every(({ status }) => status === 'succeeded');
        if (!categoriesSucceeded
          || JSON.stringify(state.checkpoints) !== JSON.stringify(existing.checkpoints)
          || JSON.stringify(state.candidates) !== JSON.stringify(existing.candidates)) {
          fail('EPISODE_EXTRACTION_STATE_INVALID',
            '不可变候选结果与未完成类别 journal 不一致，禁止猜测恢复');
        }
        state = await writeEpisodeExtractionState(projectRoot, {
          ...state,
          status: 'succeeded',
          mergeReadiness: 'ready_with_candidates'
        }, document);
      }
      return existing;
    }
    fail('EPISODE_EXTRACTION_OPERATION_CONFLICT', '该剧集已有不同 operation 的候选结果');
  }
  if (!state && recoverOnly) {
    fail('EPISODE_EXTRACTION_RECOVERY_NOT_FOUND', '该剧集没有可恢复的类别提取状态');
  }
  if (state && ['waiting_user_disposition', 'failed_confirmed', 'cancelled'].includes(state.status)) {
    return state;
  }
  if (typeof runCategoryTurn !== 'function') {
    throw new TypeError('runCategoryTurn must be configured before episode extraction');
  }
  state ??= createEpisodeExtractionState({ document, episodeIndex, operationId });
  await writeEpisodeExtractionState(projectRoot, state, document);
  let persist = Promise.resolve();
  const updateState = (operation) => {
    const next = persist.then(async () => {
      state = operation(structuredClone(state));
      return writeEpisodeExtractionState(projectRoot, state, document);
    });
    persist = next.then(() => undefined, () => undefined);
    return next;
  };
  const reconcileUnknownAttempt = async (category) => {
    const entry = state.categories.find((item) => item.category === category);
    const uncertain = entry.attempts.at(-1);
    if (entry.status !== 'reconciling_outcome' || uncertain?.status !== 'outcome_unknown') {
      return 'not_needed';
    }
    if (typeof reconcileCategoryTurn !== 'function') return 'unknown';
    let reconciliation;
    try {
      reconciliation = await reconcileCategoryTurn(Object.freeze({
        operationId,
        episodeIndex,
        category,
        attempt: uncertain.attempt,
        threadId: uncertain.threadId,
        turnId: uncertain.turnId,
        sourceFingerprint: document.sourceFingerprint
      }));
    } catch {
      return 'unknown';
    }
    if (reconciliation?.status === 'unknown') return 'unknown';
    if (reconciliation?.status === 'failed') {
      await updateState((current) => {
        const currentEntry = current.categories.find((item) => item.category === category);
        const currentAttempt = currentEntry.attempts.at(-1);
        currentAttempt.status = 'failed';
        currentAttempt.failure = {
          kind: typeof reconciliation.failureKind === 'string'
            ? reconciliation.failureKind
            : 'boundary',
          code: typeof reconciliation.code === 'string'
            ? reconciliation.code
            : 'EPISODE_CATEGORY_RECONCILED_FAILED',
          message: typeof reconciliation.message === 'string'
            ? reconciliation.message
            : `单集 ${category} 原 attempt 对账证明失败`,
          action: currentAttempt.attempt === 3 ? 'retry_exhausted' : 'retry_new_thread'
        };
        currentEntry.status = currentAttempt.attempt === 3 ? 'exhausted' : 'pending';
        current.status = 'running';
        return current;
      });
      return 'failed';
    }
    if (reconciliation?.status !== 'succeeded') return 'unknown';
    const result = await runCategory({
      runCategoryTurn: async () => reconciliation,
      operationId,
      document,
      episode,
      category,
      attempt: uncertain.attempt
    });
    if (result.threadId !== uncertain.threadId || result.turnId !== uncertain.turnId) {
      fail('EPISODE_CATEGORY_RECONCILIATION_IDENTITY_MISMATCH',
        `单集 ${category} 对账结果不属于原 exact thread/turn`);
    }
    await updateState((current) => {
      const currentEntry = current.categories.find((item) => item.category === category);
      const currentAttempt = currentEntry.attempts.at(-1);
      currentAttempt.status = 'succeeded';
      currentAttempt.failure = null;
      currentEntry.status = 'succeeded';
      currentEntry.checkpoint = result.checkpoint;
      currentEntry.candidates = result.candidates;
      current.status = 'running';
      return current;
    });
    return 'succeeded';
  };
  const runWithRetries = async (category) => {
    let existingCategory = state.categories.find((entry) => entry.category === category);
    if (existingCategory.status === 'succeeded') return;
    if (existingCategory.status === 'reconciling_outcome') {
      const reconciled = await reconcileUnknownAttempt(category);
      if (reconciled === 'unknown' || reconciled === 'succeeded') return reconciled;
      existingCategory = state.categories.find((entry) => entry.category === category);
    }
    for (let attempt = existingCategory.attempts.length + 1; attempt <= 3; attempt += 1) {
      await updateState((current) => {
        current.categories.find((entry) => entry.category === category).status = 'running';
        return current;
      });
      try {
        const result = await runCategory({
          runCategoryTurn, operationId, document, episode, category, attempt
        });
        await updateState((current) => {
          const entry = current.categories.find((item) => item.category === category);
          if (entry.attempts.some(({ threadId }) => threadId === result.threadId)) {
            fail('EPISODE_CATEGORY_THREAD_REUSED', `单集 ${category} retry 必须创建新 thread`);
          }
          entry.status = 'succeeded';
          entry.attempts.push({
            attempt, threadId: result.threadId, turnId: result.turnId,
            status: 'succeeded', failure: null
          });
          entry.checkpoint = result.checkpoint;
          entry.candidates = result.candidates;
          return current;
        });
        return;
      } catch (error) {
        if (error?.code === 'EPISODE_CATEGORY_THREAD_REUSED') throw error;
        await updateState((current) => {
          const entry = current.categories.find((item) => item.category === category);
          if (entry.attempts.some(({ threadId }) => threadId === error.threadId)) {
            fail('EPISODE_CATEGORY_THREAD_REUSED', `单集 ${category} retry 必须创建新 thread`);
          }
          entry.status = error.outcomeUnknown
            ? 'reconciling_outcome'
            : attempt === 3 ? 'exhausted' : 'pending';
          entry.attempts.push({
            attempt, threadId: error.threadId, turnId: error.turnId,
            status: error.outcomeUnknown ? 'outcome_unknown' : 'failed',
            failure: {
              kind: error.failureKind ?? 'boundary',
              code: error.code ?? 'EPISODE_CATEGORY_EXTRACTION_FAILED',
              message: String(error.message || `单集 ${category} 候选提取失败`),
              action: error.outcomeUnknown
                ? 'reconcile_exact_turn'
                : attempt === 3 ? 'retry_exhausted' : 'retry_new_thread'
            }
          });
          if (error.outcomeUnknown) current.status = 'reconciling_outcome';
          return current;
        });
        if (error.outcomeUnknown) {
          const reconciled = await reconcileUnknownAttempt(category);
          if (reconciled === 'unknown' || reconciled === 'succeeded') return reconciled;
        }
      }
    }
  };
  const categoryOutcomes = await Promise.all(EPISODE_CANDIDATE_CATEGORIES.map(runWithRetries));
  if (categoryOutcomes.includes('unknown')) {
    return updateState((current) => {
      current.status = 'reconciling_outcome';
      current.mergeReadiness = 'not_ready';
      current.checkpoints = current.categories
        .filter(({ status: categoryStatus }) => categoryStatus === 'succeeded')
        .map(({ checkpoint }) => checkpoint);
      current.candidates = current.categories.flatMap(({ candidates }) => candidates);
      return current;
    });
  }
  const categoryResults = state.categories.filter(({ status }) => status === 'succeeded');
  if (categoryResults.length !== EPISODE_CANDIDATE_CATEGORIES.length) {
    return updateState((current) => {
      current.status = 'waiting_user_disposition';
      current.mergeReadiness = 'waiting_user_disposition';
      current.checkpoints = current.categories
        .filter(({ status: categoryStatus }) => categoryStatus === 'succeeded')
        .map(({ checkpoint }) => checkpoint);
      current.candidates = current.categories.flatMap(({ candidates }) => candidates);
      return current;
    });
  }
  const result = await writeEpisodeCandidateResult(projectRoot, Object.freeze({
    status: 'succeeded',
    operationId,
    episodeIndex,
    sourceFingerprint: document.sourceFingerprint,
    checkpoints: categoryResults.map(({ checkpoint }) => checkpoint),
    candidates: categoryResults.flatMap(({ candidates }) => candidates)
  }), document);
  await updateState((current) => {
    current.status = 'succeeded';
    current.mergeReadiness = 'ready_with_candidates';
    current.checkpoints = result.checkpoints;
    current.candidates = result.candidates;
    return current;
  });
  return result;
};
