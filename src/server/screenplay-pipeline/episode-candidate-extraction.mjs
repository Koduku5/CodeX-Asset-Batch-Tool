import { fail } from './contracts.mjs';
import { episodeExtractionTasks, CURRENT_EPISODE_SCHEMA_VERSION, episodeCandidateContext,
  episodeCandidateOutputSchema, jsonSha256 } from './episode-candidate-schema.mjs';
import { readEpisodeCandidateResult, readEpisodeCandidateResults, writeEpisodeCandidateResult, validateEpisodeCandidateResult } from './episode-candidate-store.mjs';
import { runEpisodeCategoryTurn } from './episode-category-turn.mjs';
import { createEpisodeExtractionState, readEpisodeExtractionState, readEpisodeExtractionStates, transitionEpisodeAggregateState,
  writeEpisodeExtractionState } from './episode-extraction-state.mjs';
import { episodeOperationIdIsValid } from './episode-extraction-contracts.mjs';
import { episodeRepairOutputSchema } from './episode-repair-sources.mjs';

const combineInstructions = (...values) => values.filter(Boolean).reduce((combined, value) =>
  combined.includes(value) ? combined : combined ? `${combined}\n${value}` : value, '');

export const extractEpisodeCandidates = async ({
  projectId = null, projectRoot, document, episodeIndex, operationId, runEpisodeSession,
  recoverOnly = false, authorizeCategoryAttempt = async () => {}, authorizeCompletion = async () => {},
  commit = async operation => { await authorizeCompletion(); return operation(); },
  recordInvocationIdentity = async () => {}, storage = null, initialState = null, repairContext = null
}) => {
  const readState = storage?.readState ?? readEpisodeExtractionState;
  const writeState = storage?.writeState ?? writeEpisodeExtractionState;
  const readResult = storage?.readResult ?? readEpisodeCandidateResult;
  const writeResult = storage?.writeResult ?? writeEpisodeCandidateResult;
  if (!Number.isSafeInteger(episodeIndex) || episodeIndex < 1) fail('INVALID_EPISODE_INDEX', 'episodeIndex 必须是从 1 开始的内部剧集索引');
  if (!episodeOperationIdIsValid(operationId)) fail('INVALID_OPERATION_ID', 'operationId 格式无效');
  if (document.phase !== 'frozen') fail('SCREENPLAY_SOURCE_NOT_FROZEN', '开始单集候选提取前必须冻结剧本来源');
  const episode = document.episodes.find(item => item.episodeIndex === episodeIndex);
  if (!episode) fail('EPISODE_NOT_FOUND', '内部 episodeIndex 不存在于规范化剧本');
  let state = await readState(projectRoot, episodeIndex, document) ?? initialState;
  if (state && (state.protocolVersion !== 4 || state.schemaVersion !== CURRENT_EPISODE_SCHEMA_VERSION)) {
    fail('EPISODE_EXTRACTION_RESTART_REQUIRED', '当前提取只接受 v13 原生父子会话资料，请重新分析旧资料');
  }
  const existing = await readResult(projectRoot, episodeIndex, document);
  if (existing) {
    validateEpisodeCandidateResult(existing, document, episodeIndex);
    if (existing.operationId !== operationId) fail('EPISODE_EXTRACTION_OPERATION_CONFLICT', '该剧集已有其他 operation 的候选结果');
    if (state && state.status !== 'succeeded') {
      if (state.operationId !== operationId || state.categories.some(entry => entry.status !== 'succeeded')
        || state.reviewPending === true
        || JSON.stringify(state.categories.map(entry => entry.checkpoint)) !== JSON.stringify(existing.checkpoints)
        || JSON.stringify(state.categories.flatMap(entry => entry.candidates)) !== JSON.stringify(existing.candidates)) {
        fail('EPISODE_EXTRACTION_STATE_INVALID', '已发布候选与单集答卷或主会话审核状态不一致');
      }
      state = await commit(() => writeState(projectRoot,
        transitionEpisodeAggregateState(state, { status: 'succeeded', mergeReadiness: 'ready_with_candidates' }), document));
    }
    return existing;
  }
  if (state && state.operationId !== operationId) fail('EPISODE_EXTRACTION_OPERATION_CONFLICT', '该剧集已有不同 operation 的候选提取状态');
  if (!state) {
    const [priorStates, priorResults] = await Promise.all([
      readEpisodeExtractionStates(projectRoot, document), readEpisodeCandidateResults(projectRoot, document)
    ]);
    if (priorStates.some(previous => previous.schemaVersion !== CURRENT_EPISODE_SCHEMA_VERSION)
      || priorResults.some(previous => previous.checkpoints.some(checkpoint => checkpoint.category !== 'narrative'
        && !checkpoint.schemaId.endsWith(`/v${CURRENT_EPISODE_SCHEMA_VERSION}`)))) {
      fail('EPISODE_EXTRACTION_RESTART_REQUIRED', '本项目已有旧字段约定的提取资料，不能混入新的未完成剧集；原资料保留，请重新分析');
    }
  }
  if (!state && recoverOnly) fail('EPISODE_EXTRACTION_RECOVERY_NOT_FOUND', '该剧集没有可恢复的提取状态');
  if (state && ['waiting_user_disposition', 'failed_confirmed', 'cancelled'].includes(state.status)) return state;
  if (typeof runEpisodeSession !== 'function') throw new TypeError('原生 runEpisodeSession 必须配置');
  const schemaVersion = CURRENT_EPISODE_SCHEMA_VERSION;
  const tasks = episodeExtractionTasks(schemaVersion);
  state ??= createEpisodeExtractionState({ document, episodeIndex, operationId, schemaVersion });
  let writes = Promise.resolve();
  const update = operation => {
    const next = writes.then(() => commit(async () => {
      state = await writeState(projectRoot, operation(structuredClone(state)), document);
      return state;
    }));
    writes = next.catch(() => {});
    return next;
  };
  await update(value => value);
  const stop = (status, error) => update(value => {
    if (error) value.lastFailure = { code: error.code ?? 'EPISODE_SESSION_FAILED', message: String(error.message) };
    return transitionEpisodeAggregateState(value, { status,
      mergeReadiness: status === 'waiting_user_disposition' ? 'waiting_user_disposition' : 'not_ready' });
  });
  const saveResult = async (category, response) => {
    const entry = state.categories.find(item => item.category === category);
    const recordedAttempt = entry.attempts.find(attempt => attempt.threadId === response.threadId
      && attempt.turnId === response.turnId);
    if (recordedAttempt && (recordedAttempt.status !== 'running' || recordedAttempt !== entry.attempts.at(-1))) return;
    // Receipt replay can resume between persisting the running identity and
    // committing its validated result. Settle that attempt instead of appending
    // a duplicate thread/turn identity and exhausting the parent retry budget.
    const attempt = recordedAttempt?.attempt ?? entry.attempts.length + 1;
    await update(value => {
      const current = value.categories.find(item => item.category === category);
      current.status = 'running'; current.checkpoint = null; current.candidates = [];
      if (!recordedAttempt) current.attempts.push({ attempt, threadId: response.threadId, turnId: response.turnId, status: 'running', failure: null });
      return value;
    });
    try {
      const result = await runEpisodeCategoryTurn({ operationId, document, episode, category, attempt, schemaVersion,
        repairBindings: repairContext?.bindingsByCategory?.[category] ?? null,
        recordAttemptIdentity: async identity => recordInvocationIdentity(identity),
        runCategoryTurn: async invocation => {
          await invocation.recordAttemptIdentity(response);
          if (response.error) throw Object.assign(new Error(response.error.message), response.error,
            { threadId: response.threadId, turnId: response.turnId, outcomeUnknown: false });
          return response;
        } });
      await update(value => {
        const current = value.categories.find(item => item.category === category);
        current.status = 'succeeded'; current.checkpoint = result.checkpoint; current.candidates = result.candidates;
        current.response = response; current.instruction = null; current.semanticIssue = false;
        delete current.retainedReceipt;
        current.attempts.at(-1).status = 'succeeded';
        return value;
      });
    } catch (error) {
      await update(value => {
        const current = value.categories.find(item => item.category === category);
        current.semanticIssue = error.failureKind === 'semantic';
        if (!current.semanticIssue) current.executionFailures += 1;
        current.status = current.executionFailures >= current.failureLimit ? 'exhausted' : 'pending';
        current.attempts.at(-1).status = 'failed';
        current.attempts.at(-1).failure = { kind: error.failureKind ?? 'boundary', code: error.code ?? 'EPISODE_CHILD_FAILED',
          message: error.message, action: current.status === 'exhausted' ? 'retry_exhausted' : 'retry_new_thread' };
        // A malformed replacement is not evidence that the original correction
        // was addressed. Keep it alongside the new validation feedback.
        current.instruction = combineInstructions(error.message, current.instruction);
        value.lastFailure = { code: error.code ?? 'EPISODE_CHILD_FAILED', message: error.message };
        return value;
      });
    }
  };
  while (true) {
    if (state.parentFailures >= state.parentFailureLimit || state.categories.some(entry => entry.status === 'exhausted')) {
      return stop('waiting_user_disposition');
    }
    try { await authorizeCategoryAttempt({ episodeIndex,
      startingEpisode: state.session.parentThreadId === null && state.parentFailures === 0 }); }
    catch (error) { if (error.code === 'SCREENPLAY_RUN_PAUSED') return state; throw error; }
    let round;
    try {
      round = await runEpisodeSession({ projectId, operationId, episodeIndex, sourceFingerprint: document.sourceFingerprint,
        episode: episodeCandidateContext({ episode, normalizedText: document.normalizedText }), session: state.session,
        semanticReworkRound: state.semanticReworkRounds,
        semanticReworkLimit: state.semanticReworkLimit ?? 2,
        manualRetry: state.manualRetry === true,
        parentReviewFeedback: state.parentReviewFeedback ?? null,
        ...(repairContext ? { candidateRepair: repairContext } : {}),
        reconcile: state.status === 'reconciling_outcome' || state.session.pendingDispatch === true
          || state.session.turns.some(turn => turn.status === 'inProgress'),
        tasks: tasks.map(category => {
          const entry = state.categories.find(item => item.category === category);
          return { category, execute: entry.status !== 'succeeded' || entry.instruction !== null,
            instruction: entry.instruction,
            outputSchema: episodeRepairOutputSchema(episodeCandidateOutputSchema({ episodeIndex, category,
              sourceFingerprint: document.sourceFingerprint, version: schemaVersion }), repairContext?.bindingsByCategory?.[category] ?? null) };
        }),
        retainedResults: state.categories.filter(entry => entry.status === 'succeeded').map(entry => ({
          category: entry.category, output: entry.response.output,
          receipt: { threadId: entry.response.threadId, turnId: entry.response.turnId,
            schemaId: entry.checkpoint.schemaId, promptSha256: entry.checkpoint.promptSha256 ?? null }
        })),
        // A failed correction may clear the checkpoint, but the last validated
        // answer remains the only permitted base for a later bounded edit.
        correctionBaselines: repairContext ? [] : state.categories.filter(entry => entry.response?.output)
          .map(entry => ({ category: entry.category, output: entry.response.output })),
        acceptedResults: state.categories.filter(entry => entry.status === 'succeeded'
          && entry.parentAcceptance?.outputSha256 === jsonSha256(entry.response.output))
          .map(entry => ({ category: entry.category, ...entry.parentAcceptance })),
        recordSession: session => update(value => { value.session = session; return value; }),
        onChildResult: response => saveResult(response.category, response),
        recordInvocationIdentity });
    } catch (error) {
      if (['SCREENPLAY_RUN_CANCELLED', 'SCREENPLAY_RUN_PAUSED'].includes(error.code)) throw error;
      if (error.outcomeUnknown) return stop('reconciling_outcome', error);
      await update(value => { value.parentFailures += 1; value.lastFailure = { code: error.code ?? 'EPISODE_PARENT_FAILED', message: error.message }; return value; });
      continue;
    }
    await update(value => { value.status = 'running'; value.mergeReadiness = 'not_ready'; return value; });
    for (const response of round.results) {
      if (!response.threadId || !response.turnId) {
        await update(value => {
          const entry = value.categories.find(item => item.category === response.category);
          entry.executionFailures += 1;
          entry.status = entry.executionFailures >= entry.failureLimit ? 'exhausted' : 'pending';
          entry.instruction = response.error.message;
          value.lastFailure = response.error;
          return value;
        });
      } else await saveResult(response.category, response);
    }
    if (round.parentError) {
      await update(value => { value.parentFailures += 1; value.lastFailure = round.parentError;
        value.parentReviewFeedback = round.parentError; value.reviewPending = true; return value; });
    }
    if (round.review && !round.parentError) await update(value => {
      value.parentReviewFeedback = null;
      const parent = value.session.turns.at(-1) ?? null;
      for (const category of round.review.accepted) {
        const entry = value.categories.find(item => item.category === category);
        if (entry?.status === 'succeeded') entry.parentAcceptance = {
          outputSha256: jsonSha256(entry.response.output), parentReceipt: parent,
          ruleFingerprints: structuredClone(value.session.ruleFingerprints ?? null)
        };
      }
      return value;
    });
    const rework = new Map(state.categories.filter(entry => entry.semanticIssue)
      .map(entry => [entry.category, entry.instruction]));
    const executionFeedback = new Map();
    for (const item of round.review?.rework ?? []) {
      const entry = state.categories.find(entry => entry.category === item.category);
      if (entry?.status === 'succeeded' || entry?.semanticIssue) {
        rework.set(item.category, combineInstructions(rework.get(item.category), item.instruction));
      } else if (entry) {
        // The failed physical attempt is already charged to the execution
        // budget. Forward the parent's findings on that same retry without
        // losing them or charging a second, semantic round for malformed output.
        executionFeedback.set(item.category, combineInstructions(entry.instruction, item.instruction));
      }
    }
    if (rework.size || executionFeedback.size) await update(value => {
      for (const [category, instruction] of [...rework, ...executionFeedback]) {
        value.categories.find(entry => entry.category === category).instruction = instruction;
      }
      value.reviewPending = true;
      return value;
    });
    if (rework.size) {
      if (state.manualRetry || state.semanticReworkRounds >= (state.semanticReworkLimit ?? 2)) return stop('waiting_user_disposition',
        { code: 'EPISODE_SEMANTIC_REWORK_EXHAUSTED', message: [...rework.values()].join('\n') });
      await update(value => {
        value.semanticReworkRounds += 1;
        for (const [category, instruction] of rework) {
          const entry = value.categories.find(entry => entry.category === category);
          entry.instruction = instruction; entry.semanticIssue = false;
        }
        value.reviewPending = true;
        return value;
      });
      continue;
    }
    if (round.parentError || state.categories.some(entry => entry.status !== 'succeeded')) continue;
    await update(value => { value.reviewPending = false; return value; });
    const result = await commit(() => writeResult(projectRoot, {
      status: 'succeeded', operationId, episodeIndex, sourceFingerprint: document.sourceFingerprint,
      episode: structuredClone(episode), checkpoints: state.categories.map(entry => entry.checkpoint),
      candidates: state.categories.flatMap(entry => entry.candidates)
    }, document));
    await update(value => transitionEpisodeAggregateState(value, { status: 'succeeded', mergeReadiness: 'ready_with_candidates' }));
    return result;
  }
};
