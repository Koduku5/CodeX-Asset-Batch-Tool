import { fail } from './contracts.mjs';
import {
  episodeExtractionTasks,
  episodeCandidateContext
} from './episode-candidate-schema.mjs';
import {
  readEpisodeCandidateResult,
  writeEpisodeCandidateResult
} from './episode-candidate-store.mjs';
import { runEpisodeCategoryTurn } from './episode-category-turn.mjs';
import { readFirstMergeBlock } from './first-merge-block-state.mjs';
import {
  createEpisodeExtractionState,
  readEpisodeExtractionState,
  transitionEpisodeAggregateState,
  transitionReconciledAttemptFailure,
  writeEpisodeExtractionState
} from './episode-extraction-state.mjs';
import { episodeOperationIdIsValid } from './episode-extraction-contracts.mjs';

export const extractEpisodeCandidates = async ({
  projectId = null, projectRoot, document, episodeIndex, operationId, runEpisodeSession = null,
  runCategoryTurn, reconcileCategoryTurn,
  recoverOnly = false, authorizeCategoryAttempt = async () => {}, authorizeCompletion = async () => {},
  commit = async (operation) => {
    await authorizeCompletion();
    return operation();
  },
  recordInvocationIdentity = async () => {}
}) => {
  if (!Number.isSafeInteger(episodeIndex) || episodeIndex < 1) {
    fail('INVALID_EPISODE_INDEX', 'episodeIndex 必须是从 1 开始的内部剧集索引');
  }
  if (!episodeOperationIdIsValid(operationId)) {
    fail('INVALID_OPERATION_ID', 'operationId 格式无效');
  }
  if (document.phase !== 'frozen') {
    fail('SCREENPLAY_SOURCE_NOT_FROZEN', '开始单集候选提取前必须冻结剧本来源');
  }
  const episode = document.episodes.find((item) => item.episodeIndex === episodeIndex);
  const legacy = (await readFirstMergeBlock(projectRoot, document))?.protocolVersion === 1;
  if (!episode) fail('EPISODE_NOT_FOUND', '内部 episodeIndex 不存在于规范化剧本');
  let state = await readEpisodeExtractionState(projectRoot, episodeIndex, document);
  const schemaVersion = legacy ? 4 : 8;
  const tasks = episodeExtractionTasks(schemaVersion);
  if (state && state.operationId !== operationId) {
    fail('EPISODE_EXTRACTION_OPERATION_CONFLICT', '该剧集已有不同 operation 的候选提取状态');
  }
  const existing = await readEpisodeCandidateResult(projectRoot, episodeIndex, document);
  if (existing) {
    if (existing.operationId === operationId
      && existing.sourceFingerprint === document.sourceFingerprint) {
      if (state && state.status !== 'succeeded') {
        const categoriesSucceeded = state.categories.every(({ status }) => status === 'succeeded');
        const checkpoints = state.categories.map(({ checkpoint }) => checkpoint);
        const candidates = state.categories.flatMap(({ candidates }) => candidates);
        if (!categoriesSucceeded
          || JSON.stringify(checkpoints) !== JSON.stringify(existing.checkpoints)
          || JSON.stringify(candidates) !== JSON.stringify(existing.candidates)) {
          fail('EPISODE_EXTRACTION_STATE_INVALID',
            '不可变候选结果与未完成类别 journal 不一致，禁止猜测恢复');
        }
        state = await commit(() => writeEpisodeExtractionState(projectRoot, {
          ...state,
          checkpoints,
          candidates,
          status: 'succeeded',
          mergeReadiness: 'ready_with_candidates'
        }, document));
      }
      return existing;
    }
    fail('EPISODE_EXTRACTION_OPERATION_CONFLICT', '该剧集已有不同 operation 的候选结果');
  }
  if (!legacy && state?.protocolVersion === 1) {
    fail('EPISODE_EXTRACTION_RESTART_REQUIRED', '提取任务格式已更新，请用新任务重新分析剧本');
  }
  if (!state && recoverOnly) {
    fail('EPISODE_EXTRACTION_RECOVERY_NOT_FOUND', '该剧集没有可恢复的类别提取状态');
  }
  if (state && ['failed_confirmed', 'cancelled'].includes(state.status)) {
    return state;
  }
  if (state?.status === 'waiting_user_disposition') {
    return state;
  }
  if (typeof runCategoryTurn !== 'function') {
    throw new TypeError('runCategoryTurn must be configured before episode extraction');
  }
  state ??= createEpisodeExtractionState({ document, episodeIndex, operationId, schemaVersion });
  await commit(() => writeEpisodeExtractionState(projectRoot, state, document));
  let persist = Promise.resolve();
  const updateState = (operation) => {
    const next = persist.then(async () => {
      return commit(() => {
        state = operation(structuredClone(state));
        return writeEpisodeExtractionState(projectRoot, state, document);
      });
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
    await recordInvocationIdentity({ threadId: uncertain.threadId, turnId: uncertain.turnId });
    let reconciliation;
    try {
      reconciliation = await reconcileCategoryTurn(Object.freeze({
        operationId,
        projectId,
        episodeIndex,
        category,
        attempt: uncertain.attempt,
        schemaVersion,
        threadId: uncertain.threadId,
        turnId: uncertain.turnId,
        sourceFingerprint: document.sourceFingerprint
      }));
    } catch {
      return 'unknown';
    }
    if (reconciliation?.status === 'unknown') return 'unknown';
    if (reconciliation?.status === 'failed') {
      await updateState((current) => transitionReconciledAttemptFailure(current, {
        category,
        failure: {
          kind: typeof reconciliation.failureKind === 'string'
            ? reconciliation.failureKind
            : 'boundary',
          code: typeof reconciliation.code === 'string'
            ? reconciliation.code
            : 'EPISODE_CATEGORY_RECONCILED_FAILED',
          message: typeof reconciliation.message === 'string'
            ? reconciliation.message
            : `单集 ${category} 原 attempt 对账证明失败`
        }
      }));
      return 'failed';
    }
    if (reconciliation?.status !== 'succeeded') return 'unknown';
    let result;
    try {
      result = await runEpisodeCategoryTurn({
        schemaVersion,
        runCategoryTurn: async (invocation) => {
          await invocation.recordAttemptIdentity({
            threadId: uncertain.threadId,
            turnId: uncertain.turnId
          });
          return reconciliation;
        },
        operationId,
        document,
        episode,
        category,
        attempt: uncertain.attempt,
        recordAttemptIdentity: async (identity) => {
          if (identity.threadId !== uncertain.threadId || identity.turnId !== uncertain.turnId) {
            fail('EPISODE_CATEGORY_RECONCILIATION_IDENTITY_MISMATCH',
              `单集 ${category} 对账结果不属于原 exact thread/turn`);
          }
        }
      });
    } catch (error) {
      if (error.threadId !== uncertain.threadId || error.turnId !== uncertain.turnId) {
        fail('EPISODE_CATEGORY_RECONCILIATION_IDENTITY_MISMATCH',
          `单集 ${category} 对账失败不属于原 exact thread/turn`);
      }
      await updateState((current) => transitionReconciledAttemptFailure(current, {
        category,
        failure: {
          kind: error.failureKind ?? 'boundary',
          code: error.code ?? 'EPISODE_CATEGORY_RECONCILED_INVALID',
          message: String(error.message || `单集 ${category} 对账结果无效`)
        }
      }));
      return 'failed';
    }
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
  const runWithRetries = async (category, activeRunCategoryTurn) => {
    let existingCategory = state.categories.find((entry) => entry.category === category);
    if (existingCategory.status === 'succeeded') return;
    if (existingCategory.status === 'running'
      && existingCategory.attempts.at(-1)?.status === 'running') {
      await updateState((current) => {
        const entry = current.categories.find((item) => item.category === category);
        const attempt = entry.attempts.at(-1);
        attempt.status = 'outcome_unknown';
        attempt.failure = {
          kind: 'outcome_unknown',
          code: 'EPISODE_CATEGORY_OUTCOME_UNCONFIRMED',
          message: `单集 ${category} attempt 在恢复时没有可信终态`,
          action: 'reconcile_exact_turn'
        };
        entry.status = 'reconciling_outcome';
        current.status = 'reconciling_outcome';
        return current;
      });
      existingCategory = state.categories.find((entry) => entry.category === category);
    }
    if (existingCategory.status === 'reconciling_outcome') {
      const reconciled = await reconcileUnknownAttempt(category);
      if (reconciled === 'unknown' || reconciled === 'succeeded') return reconciled;
      existingCategory = state.categories.find((entry) => entry.category === category);
    }
    const attemptLimit = 3;
    for (let attempt = existingCategory.attempts.length + 1; attempt <= attemptLimit; attempt += 1) {
      if (attempt > 1) {
        try {
          await authorizeCategoryAttempt({ category, attempt });
        } catch (error) {
          if (error?.code === 'SCREENPLAY_RUN_PAUSED') return 'paused';
          throw error;
        }
      }
      await updateState((current) => {
        current.categories.find((entry) => entry.category === category).status = 'running';
        current.status = 'running';
        current.mergeReadiness = 'not_ready';
        return current;
      });
      try {
        const result = await runEpisodeCategoryTurn({
          schemaVersion,
          runCategoryTurn: activeRunCategoryTurn,
          operationId,
          document,
          episode,
          category,
          attempt,
          recordAttemptIdentity: async (identity) => {
            await recordInvocationIdentity(identity);
            return updateState((current) => {
            const entry = current.categories.find((item) => item.category === category);
            if (entry.attempts.some(({ threadId }) => threadId === identity.threadId)) {
              fail('EPISODE_CATEGORY_THREAD_REUSED', `单集 ${category} retry 必须创建新 thread`);
            }
            if (entry.attempts.length !== attempt - 1) {
              fail('EPISODE_EXTRACTION_STATE_INVALID', `单集 ${category} attempt 序号不连续`);
            }
            entry.attempts.push({
              attempt,
              threadId: identity.threadId,
              turnId: identity.turnId,
              status: 'running',
              failure: null
            });
            entry.status = 'running';
            return current;
            });
          }
        });
        await updateState((current) => {
          const entry = current.categories.find((item) => item.category === category);
          const persistedAttempt = entry.attempts.at(-1);
          if (persistedAttempt?.attempt !== attempt
            || persistedAttempt.threadId !== result.threadId
            || persistedAttempt.turnId !== result.turnId
            || persistedAttempt.status !== 'running') {
            fail('EPISODE_EXTRACTION_STATE_INVALID',
              `单集 ${category} 成功结果不属于已持久化 attempt`);
          }
          entry.status = 'succeeded';
          persistedAttempt.status = 'succeeded';
          entry.checkpoint = result.checkpoint;
          entry.candidates = result.candidates;
          return current;
        });
        return;
      } catch (error) {
        if (['EPISODE_CATEGORY_THREAD_REUSED', 'EPISODE_CATEGORY_IDENTITY_CONFLICT',
          'EPISODE_CATEGORY_IDENTITY_NOT_PERSISTED'].includes(error?.code)) throw error;
        await updateState((current) => {
          const entry = current.categories.find((item) => item.category === category);
          const persistedAttempt = entry.attempts.at(-1);
          if (persistedAttempt?.attempt !== attempt
            || persistedAttempt.threadId !== error.threadId
            || persistedAttempt.turnId !== error.turnId
            || persistedAttempt.status !== 'running') {
            fail('EPISODE_EXTRACTION_STATE_INVALID',
              `单集 ${category} 失败结果不属于已持久化 attempt`);
          }
          entry.status = error.outcomeUnknown
            ? 'reconciling_outcome'
            : attempt === attemptLimit ? 'exhausted' : 'pending';
          persistedAttempt.status = error.outcomeUnknown ? 'outcome_unknown' : 'failed';
          persistedAttempt.failure = {
              kind: error.failureKind ?? 'boundary',
              code: error.code ?? 'EPISODE_CATEGORY_EXTRACTION_FAILED',
              message: String(error.message || `单集 ${category} 候选提取失败`),
              action: error.outcomeUnknown
                ? 'reconcile_exact_turn'
                : attempt === attemptLimit ? 'retry_exhausted' : 'retry_new_thread'
            };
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
  const runCategoryTurns = async (activeRunCategoryTurn) => {
    const settled = await Promise.allSettled(
      tasks.map((category) => (
        runWithRetries(category, activeRunCategoryTurn)
      ))
    );
    const firstRejected = settled.find(({ status }) => status === 'rejected');
    if (firstRejected) throw firstRejected.reason;
    return settled.map(({ value }) => value);
  };
  const categoryOutcomes = typeof runEpisodeSession === 'function'
    ? await runEpisodeSession(Object.freeze({
        operationId,
        episodeIndex,
        sourceFingerprint: document.sourceFingerprint,
        episode: episodeCandidateContext({ episode, normalizedText: document.normalizedText }),
        runCategoryTurns
      }))
    : await runCategoryTurns(runCategoryTurn);
  if (categoryOutcomes.includes('paused')) {
    return updateState((current) => transitionEpisodeAggregateState(current, {
      status: 'running', mergeReadiness: 'not_ready'
    }));
  }
  if (categoryOutcomes.includes('unknown')) {
    return updateState((current) => transitionEpisodeAggregateState(current, {
      status: 'reconciling_outcome', mergeReadiness: 'not_ready'
    }));
  }
  const categoryResults = state.categories.filter(({ status }) => status === 'succeeded');
  if (categoryResults.length !== tasks.length) {
    return updateState((current) => transitionEpisodeAggregateState(current, {
      status: 'waiting_user_disposition', mergeReadiness: 'waiting_user_disposition'
    }));
  }
  const result = await commit(() => writeEpisodeCandidateResult(projectRoot, Object.freeze({
    status: 'succeeded',
    operationId,
    episodeIndex,
    sourceFingerprint: document.sourceFingerprint,
    episode: schemaVersion >= 5 ? structuredClone(episode) : episodeCandidateContext({ episode, normalizedText: document.normalizedText }),
    checkpoints: categoryResults.map(({ checkpoint }) => checkpoint),
    candidates: categoryResults.flatMap(({ candidates }) => candidates)
  }), document));
  await updateState((current) => {
    current.status = 'succeeded';
    current.mergeReadiness = 'ready_with_candidates';
    current.checkpoints = result.checkpoints;
    current.candidates = result.candidates;
    return current;
  });
  return result;
};
