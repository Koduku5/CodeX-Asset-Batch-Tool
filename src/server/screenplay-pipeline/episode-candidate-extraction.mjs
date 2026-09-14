import { directedCorrectionContext, applyDirectedCorrection } from './episode-directed-correction.mjs';
import { episodeReviewCorrectionSchema, correctionFromReview } from './episode-review-correction.mjs';
import { compileEpisodeStructure } from './screenplay-structure-cues.mjs';
import Ajv2020 from 'ajv/dist/2020.js';
import { buildEpisodeAssetDirectory } from './episode-asset-directory.mjs';
import { locateKeyEvidence } from './key-evidence.mjs';
import { fail } from './contracts.mjs';
import { episodeExtractionTasks, CURRENT_EPISODE_SCHEMA_VERSION, jsonSha256, episodeCandidateContext,
  episodeCandidateOutputSchema } from './episode-candidate-schema.mjs';
import { readEpisodeCandidateResult, readEpisodeCandidateResults, writeEpisodeCandidateResult } from './episode-candidate-store.mjs';
import { runEpisodeCategoryTurn } from './episode-category-turn.mjs';
import { createEpisodeExtractionState, readEpisodeExtractionState, readEpisodeExtractionStates, transitionEpisodeAggregateState,
  writeEpisodeExtractionState } from './episode-extraction-state.mjs';
import { episodeOperationIdIsValid } from './episode-extraction-contracts.mjs';
import { readDirectorySeriesSnapshot, directoryWithSeries } from './directory-series-context.mjs';

export const extractEpisodeCandidates = async ({
  projectId = null, projectRoot, document, episodeIndex, operationId, runEpisodeSession,
  maybeFault = null, recoverOnly = false, authorizeCategoryAttempt = async () => {}, authorizeCompletion = async () => {},
  commit = async operation => { await authorizeCompletion(); return operation(); },
  recordInvocationIdentity = async () => {}
}) => {
  if (!Number.isSafeInteger(episodeIndex) || episodeIndex < 1) fail('INVALID_EPISODE_INDEX', 'episodeIndex 必须是从 1 开始的内部剧集索引');
  if (!episodeOperationIdIsValid(operationId)) fail('INVALID_OPERATION_ID', 'operationId 格式无效');
  if (document.phase !== 'frozen') fail('SCREENPLAY_SOURCE_NOT_FROZEN', '开始单集候选提取前必须冻结剧本来源');
  const episode = document.episodes.find(item => item.episodeIndex === episodeIndex);
  if (!episode) fail('EPISODE_NOT_FOUND', '内部 episodeIndex 不存在于规范化剧本');
  const episodeInput = { ...episodeCandidateContext({ episode, normalizedText: document.normalizedText }),
    structure: compileEpisodeStructure(episode, document.normalizedText) };
  const offset = document.episodes.findIndex(item => item.episodeIndex === episodeIndex);
  const predecessor = offset === 0 ? null : await readEpisodeCandidateResult(projectRoot, document.episodes[offset - 1].episodeIndex, document);
  if (offset > 0 && !predecessor) fail('EPISODE_QUEUE_BLOCKED', '前集尚未完整提交目录与剧情');
  const directory = predecessor?.directory ?? null;
  const seriesSnapshot = await readDirectorySeriesSnapshot(projectRoot, document.sourceFingerprint);
  const queryDirectory = directoryWithSeries(directory, seriesSnapshot, document.sourceFingerprint);
  let state = await readEpisodeExtractionState(projectRoot, episodeIndex, document);
  if (state?.executionMode === 'category_lanes_v1') fail('EPISODE_EXTRACTION_RESTART_REQUIRED', '本项目使用分类独立流水线，请通过项目调度继续或恢复，不能切回逐集父查漏');
  const existing = await readEpisodeCandidateResult(projectRoot, episodeIndex, document);
  if (existing) {
    if (existing.operationId !== operationId) fail('EPISODE_EXTRACTION_OPERATION_CONFLICT', '该剧集已有其他 operation 的候选结果');
    if (state && state.status !== 'succeeded') {
      if (state.operationId !== operationId || state.categories.some(entry => entry.status !== 'succeeded')
        || state.reviewPending === true
        || JSON.stringify(state.categories.map(entry => entry.checkpoint)) !== JSON.stringify(existing.checkpoints)
        || JSON.stringify(state.categories.flatMap(entry => entry.candidates)) !== JSON.stringify(existing.candidates)) {
        fail('EPISODE_EXTRACTION_STATE_INVALID', '已发布候选与单集答卷或主会话审核状态不一致');
      }
      state = await commit(() => writeEpisodeExtractionState(projectRoot,
        transitionEpisodeAggregateState(state, { status: 'succeeded', mergeReadiness: 'ready_with_candidates' }), document));
    }
    return existing;
  }
  if (state && state.operationId !== operationId) fail('EPISODE_EXTRACTION_OPERATION_CONFLICT', '该剧集已有不同 operation 的候选提取状态');
  if (state && state.protocolVersion !== 4) fail('EPISODE_EXTRACTION_RESTART_REQUIRED', '旧提取任务不能冒充原生父子会话，请重新分析');
  if (state && state.schemaVersion !== CURRENT_EPISODE_SCHEMA_VERSION) fail('EPISODE_EXTRACTION_RESTART_REQUIRED', '候选字段已更新，旧的未完成检查点保留，请重新分析以使用新规则');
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
  const reviewSchema = episodeReviewCorrectionSchema(tasks);
  state ??= createEpisodeExtractionState({ document, episodeIndex, operationId, schemaVersion });
  let writes = Promise.resolve();
  const update = operation => {
    const next = writes.then(() => commit(async () => {
      state = await writeEpisodeExtractionState(projectRoot, operation(structuredClone(state)), document);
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
      const result = await runEpisodeCategoryTurn({ operationId, document, episode, category, attempt, schemaVersion, directoryRevision: directory?.revision ?? null,
        recordAttemptIdentity: async identity => recordInvocationIdentity(identity),
        runCategoryTurn: async invocation => {
          await invocation.recordAttemptIdentity(response);
          if (response.error) throw Object.assign(new Error(response.error.message), response.error,
            { threadId: response.threadId, turnId: response.turnId, outcomeUnknown: false });
          return response;
        } });
      buildEpisodeAssetDirectory({ candidates: result.candidates, checkpoints: [], episodeIndex,
        sourceFingerprint: document.sourceFingerprint, previousRevision: directory?.revision ?? null }, directory, seriesSnapshot);
      await update(value => {
        const current = value.categories.find(item => item.category === category);
        current.status = 'succeeded'; current.checkpoint = result.checkpoint; current.candidates = result.candidates;
        current.response = response; current.instruction = null; current.semanticIssue = false;
        current.attempts.at(-1).status = 'succeeded';
        return value;
      });
    } catch (error) {
      await update(value => {
        const current = value.categories.find(item => item.category === category);
        current.semanticIssue = false;
        current.executionFailures += 1;
        current.status = current.executionFailures >= current.failureLimit ? 'exhausted' : 'pending';
        current.attempts.at(-1).status = 'failed';
        current.attempts.at(-1).failure = { kind: error.failureKind ?? 'boundary', code: error.code ?? 'EPISODE_CHILD_FAILED',
          message: error.message, action: current.status === 'exhausted' ? 'retry_exhausted' : 'retry_new_thread' };
        current.instruction = error.message;
        value.lastFailure = { code: error.code ?? 'EPISODE_CHILD_FAILED', message: error.message };
        return value;
      });
    }
  };
  const correctFinding = async (finding, suppliedResponse = null) => {
    const entry = state.categories.find(item => item.category === finding.category);
    const outputSchema = episodeCandidateOutputSchema({ episodeIndex, category: finding.category,
      sourceFingerprint: document.sourceFingerprint, version: schemaVersion });
    const context = directedCorrectionContext(finding, entry.response.output, outputSchema);
    const response = suppliedResponse ?? await runEpisodeSession({ phase: 'directed', projectId, operationId, episodeIndex,
      episode: episodeInput, sourceFingerprint: document.sourceFingerprint,
      session: state.session,
      finding: state.parentReview?.inlineFailures?.[finding.id] ? { ...finding,
        instruction: `${finding.instruction}\n本次直接修正未通过程序校验：${state.parentReview.inlineFailures[finding.id].message}。按当前 targets 修正，仅处理此问题。` } : finding,
      targets: context.targets, outputSchema: context.outputSchema,
      reviewAttempt: state.parentFailures + 1, tasks: [{ category: finding.category, outputSchema }],
      recordRequest: (key, request) => update(value => { value.session.requests ??= {}; value.session.requests[key] = request; return value; }),
      recordInvocationIdentity, authorizeDispatch: () => authorizeCategoryAttempt({ episodeIndex, startingEpisode: false }) });
    const validate = new Ajv2020({ strict: true }).compile(context.outputSchema);
    if (!validate(response.directed) || !response.directedIdentity?.threadId || !response.directedIdentity?.turnId) {
      fail('EPISODE_DIRECTED_INVALID', '定向答卷或请求身份无效');
    }
    const evidence = response.directed.evidence.map(quote => locateKeyEvidence({ quote, episode, document }));
    const output = applyDirectedCorrection(entry.response.output, outputSchema, finding, response.directed);
    const updatedResponse = { ...response.directedIdentity, category: finding.category, output, toolCalls: [], promptSha256: entry.response.promptSha256 };
    const sameAttempt = entry.attempts.at(-1)?.threadId === response.directedIdentity.threadId
      && entry.attempts.at(-1)?.turnId === response.directedIdentity.turnId;
    const validated = await runEpisodeCategoryTurn({ operationId, document, episode, category: finding.category,
      schemaVersion, attempt: entry.attempts.length + (sameAttempt ? 0 : 1), directoryRevision: directory?.revision ?? null,
      recordAttemptIdentity: recordInvocationIdentity,
      runCategoryTurn: async request => { await request.recordAttemptIdentity(response.directedIdentity); return updatedResponse; } });
    buildEpisodeAssetDirectory({ candidates: validated.candidates, checkpoints: [], episodeIndex,
      sourceFingerprint: document.sourceFingerprint, previousRevision: directory?.revision ?? null }, directory, seriesSnapshot);
    await update(value => {
      const target = value.categories.find(item => item.category === finding.category);
      target.candidates = validated.candidates; target.checkpoint = validated.checkpoint; target.response = updatedResponse;
      if (!sameAttempt) target.attempts.push({ attempt: target.attempts.length + 1, ...response.directedIdentity, status: 'succeeded', failure: null });
      value.directedResults ??= [];
      value.directedResults.push({ ...response.directed, evidence, ...response.directedIdentity });
      return value;
    });
  };
  const publish = async () => {
    const receipt = {
      status: 'succeeded', operationId, episodeIndex, sourceFingerprint: document.sourceFingerprint,
      episode: structuredClone(episode), checkpoints: state.categories.map(entry => entry.checkpoint),
      candidates: state.categories.flatMap(entry => entry.candidates), parentReview: { ...state.parentReview, finalHash: jsonSha256(state.categories.map(entry => entry.checkpoint)) },
      directedResults: state.directedResults ?? [], previousRevision: directory?.revision ?? null
    };
    receipt.directory = buildEpisodeAssetDirectory(receipt, directory, seriesSnapshot);
    await authorizeCompletion();
    const result = await commit(async () => {
      await maybeFault?.('before_episode_publication');
      const saved = await writeEpisodeCandidateResult(projectRoot, receipt, document);
      await maybeFault?.('after_episode_publication');
      return saved;
    });
    await update(value => transitionEpisodeAggregateState(value, { status: 'succeeded', mergeReadiness: 'ready_with_candidates' }));
    return result;
  };
  while (true) {

    if (state.parentFailures >= state.parentFailureLimit || state.categories.some(entry => entry.status === 'exhausted')) {
      return stop('waiting_user_disposition');
    }
    if (!state.reviewPending && state.parentReview && state.categories.every(entry => entry.status === 'succeeded')) {
      const inline = state.parentReview.findings.filter(finding => finding.correction
        && !state.directedResults?.some(result => result.findingId === finding.id)
        && !state.parentReview.inlineFailures?.[finding.id]);
      for (const finding of inline) {
        try {
          const correction = correctionFromReview(finding);
          const applied = state.directedResults?.filter(result => result.threadId === state.parentReview.threadId
            && result.turnId === state.parentReview.turnId
            && state.parentReview.findings.some(item => item.id === result.findingId && item.category === finding.category)) ?? [];
          if (correction.patches.some(patch => applied.some(result => result.patches.some(previous =>
            !(patch.path.endsWith('/-') && previous.path === patch.path)
            && (patch.path === previous.path || patch.path.startsWith(previous.path + '/') || previous.path.startsWith(patch.path + '/')))))) {
            fail('EPISODE_REVIEW_PATCH_CONFLICT', '同次查漏补丁路径重叠，须结合已应用资料定向核对');
          }
          await correctFinding(finding, { directed: correction,
            directedIdentity: { threadId: state.parentReview.threadId, turnId: state.parentReview.turnId } });
        } catch (error) {
          if (['SCREENPLAY_RUN_PAUSED', 'SCREENPLAY_RUN_CANCELLED'].includes(error.code)) throw error;
          await update(value => {
            value.parentReview.inlineFailures ??= {};
            value.parentReview.inlineFailures[finding.id] = { code: error.code ?? 'EPISODE_REVIEW_PATCH_INVALID', message: error.message };
            return value;
          });
        }
        await maybeFault?.('after_inline_correction');
      }
      const pending = state.parentReview.findings.filter(finding => !state.directedResults?.some(result => result.findingId === finding.id));
      if (!pending.length) return publish();
      // Findings only write their own category. Admit at most one per category
      // so independent groups can overlap without racing same-group patches.
      const groups = new Set();
      const batch = pending.filter(finding => {
        if (groups.has(finding.category)) return false;
        groups.add(finding.category); return true;
      });
      const settled = await Promise.allSettled(batch.map(finding => correctFinding(finding)));
      for (const result of settled) {
        if (result.status === 'fulfilled') continue;
        const error = result.reason;
        if (['SCREENPLAY_RUN_PAUSED', 'SCREENPLAY_RUN_CANCELLED'].includes(error.code)) throw error;
        if (error.outcomeUnknown) return stop('reconciling_outcome', error);
        if (error.code === 'SCREENPLAY_AGENT_TURN_TIMEOUT') {
          await update(value => { value.parentFailures = value.parentFailureLimit; return value; });
          return stop('waiting_user_disposition', error);
        }
        await update(value => { value.parentFailures += 1; value.lastFailure = { code: error.code ?? 'EPISODE_DIRECTED_FAILED', message: error.message }; return value; });
      }
      continue;
    }
    try { await authorizeCategoryAttempt({ episodeIndex,
      startingEpisode: state.session.parentThreadId === null && state.parentFailures === 0 }); }
    catch (error) { if (error.code === 'SCREENPLAY_RUN_PAUSED') return state; throw error; }
    let round;
    try {
      const phase = state.categories.every(entry => entry.status === 'succeeded' && !entry.instruction) ? 'review' : 'extract';
      round = await runEpisodeSession({ phase, directory: queryDirectory, outputSchema: phase === 'review' ? reviewSchema : null, projectId, operationId, episodeIndex, sourceFingerprint: document.sourceFingerprint,
        episode: episodeInput, session: state.session,
        semanticReworkRound: state.semanticReworkRounds,
        semanticReworkLimit: state.semanticReworkLimit ?? 2,
        manualRetry: state.manualRetry === true,
        reconcile: state.status === 'reconciling_outcome' || state.session.pendingDispatch === true
          || state.session.turns.some(turn => turn.status === 'inProgress'),
        tasks: tasks.map(category => {
          const entry = state.categories.find(item => item.category === category);
          return { category, attempt: entry.executionFailures + 1, execute: entry.status !== 'succeeded' || entry.instruction !== null,
            instruction: entry.instruction,
            outputSchema: episodeCandidateOutputSchema({ episodeIndex, category, sourceFingerprint: document.sourceFingerprint, version: schemaVersion }) };
        }),
        retainedResults: state.categories.filter(entry => entry.status === 'succeeded').map(entry => ({ category: entry.category, output: entry.response.output })),
        reviewAttempt: state.parentFailures + 1,
        authorizeDispatch: () => authorizeCategoryAttempt({ episodeIndex, startingEpisode: false }),
        recordRequest: (key, request) => update(value => { value.session.requests ??= {}; value.session.requests[key] = request; return value; }),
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
    for (const response of round.results ?? []) {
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
      await update(value => { value.parentFailures += 1; value.lastFailure = round.parentError; value.reviewPending = true; return value; });
    }
    if (round.parentError || state.categories.some(entry => entry.status !== 'succeeded')) continue;
    if (!round.review) continue;
    const validateReview = new Ajv2020({ strict: true }).compile(reviewSchema);
    if (!validateReview(round.review) || !round.reviewIdentity?.threadId || !round.reviewIdentity?.turnId) {
      await update(value => { value.parentFailures += 1; value.lastFailure = { code: 'EPISODE_REVIEW_INVALID', message: '父查漏答卷或回执身份无效' }; return value; });
      continue;
    }
    try {
      if (new Set(round.review.findings.map(finding => finding.id)).size !== round.review.findings.length) fail('EPISODE_REVIEW_INVALID', '查漏编号重复');
      for (const finding of round.review.findings) {
        for (const quote of finding.evidence) locateKeyEvidence({ quote, episode, document });
        const entry = state.categories.find(item => item.category === finding.category);
        directedCorrectionContext(finding, entry.response.output, episodeCandidateOutputSchema({ episodeIndex,
          category: finding.category, sourceFingerprint: document.sourceFingerprint, version: schemaVersion }));
      }
    } catch (error) {
      await update(value => { value.parentFailures += 1; value.lastFailure = { code: error.code, message: error.message }; return value; });
      continue;
    }
    await recordInvocationIdentity(round.reviewIdentity);
    await update(value => { value.parentReview = { ...round.reviewIdentity, findings: round.review.findings,
      checkpoints: value.categories.map(entry => entry.checkpoint),
      outputs: value.categories.map(entry => ({ category: entry.category, output: entry.response.output })),
      inputHash: jsonSha256(value.categories.map(entry => entry.checkpoint)) }; return value; });

    await update(value => { value.reviewPending = false; return value; });
    continue;
  }
};
