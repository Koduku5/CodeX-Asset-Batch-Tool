import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fail } from './contracts.mjs';
import { CURRENT_EPISODE_SCHEMA_VERSION, episodeExtractionTasks, jsonSha256 } from './episode-candidate-schema.mjs';
import { episodeOperationIdIsValid } from './episode-extraction-contracts.mjs';
import { readEpisodeCandidateResult, readEpisodeCandidateResults, validateEpisodeCandidateResult } from './episode-candidate-store.mjs';
import { readEpisodeExtractionState, validateEpisodeExtractionState, transitionEpisodeAggregateState,
  transitionEpisodeDisposition, withEpisodeExtractionClaim } from './episode-extraction-state.mjs';
import { extractEpisodeCandidates } from './episode-candidate-extraction.mjs';
import { BUNDLED_SCREENPLAY_PROMPT_ROOT, readScreenplayAgentPrompt } from './agent-prompt-resource.mjs';
import { locateKeyEvidence, readEvidenceContext } from './key-evidence.mjs';
import { buildEpisodeRepairSourceBindings, validateEpisodeRepairSourceDispositions } from './episode-repair-sources.mjs';
import { candidateRevisionEpisodeRoot, readCandidateRevisionJson, writeCandidateRevisionJson,
  readEpisodeCandidateRevision, publishEpisodeCandidateRevision } from './episode-candidate-revisions.mjs';
import { MergePartitionStore } from './first-merge-partition-store.mjs';
import { isRecordedRepairContinuation } from './candidate-repair-binding.mjs';
import { prepareHistoricalRepairContexts } from './historical-repair-context.mjs';
import { revalidatePendingEpisodeReceipt } from './episode-receipt-revalidation.mjs';
import { EPISODE_ANSWER_TRANSPORT_VERSION } from './episode-evidence-transport.mjs';

const hashText = text => createHash('sha256').update(text, 'utf8').digest('hex');
const unique = values => [...new Set(values)];
const taskFor = category => ['characters', 'extras'].includes(category) ? 'people'
  : ['scenes', 'props'].includes(category) ? 'scene_props' : category;
const requestPath = (projectRoot, episodeIndex, operationId) => join(candidateRevisionEpisodeRoot(projectRoot, episodeIndex),
  'requests', `${jsonSha256(operationId)}.json`);
const statePath = (projectRoot, request) => join(candidateRevisionEpisodeRoot(projectRoot, request.episodeIndex),
  'pending', `${request.repairId}.json`);
const blocked = state => Object.assign(new Error(state.lastFailure?.message ?? '候选局部修订尚未完成'), {
  code: state.status === 'reconciling_outcome' ? 'EPISODE_REPAIR_OUTCOME_UNKNOWN' : 'EPISODE_REPAIR_RETRIES_EXHAUSTED',
  outcomeUnknown: state.status === 'reconciling_outcome', retriesExhausted: state.status !== 'reconciling_outcome',
  failureCode: state.lastFailure?.code
});
const assertCurrentRepairState = state => {
  if (state?.schemaVersion !== CURRENT_EPISODE_SCHEMA_VERSION
    || state.categories.some(entry => entry.checkpoint && !entry.checkpoint.schemaId.endsWith(`/v${CURRENT_EPISODE_SCHEMA_VERSION}`))) {
    fail('EPISODE_EXTRACTION_RESTART_REQUIRED', '局部修订只接受完整 v13 原回执，请重新分析旧资料');
  }
};

const canonicalContexts = (sourceContexts, document) => sourceContexts.map(context => {
  if (!context || !Number.isSafeInteger(context.episodeIndex) || !Number.isSafeInteger(context.sceneIndex)
    || context.sourceKind && context.sourceKind !== 'current'
    || context.sourceFingerprint && context.sourceFingerprint !== document.sourceFingerprint) {
    fail('EPISODE_REPAIR_SOURCE_INVALID', '候选修订补证必须标明真实集场');
  }
  if (context.text === undefined) return readEvidenceContext({ document, episodeIndex: context.episodeIndex, sceneIndex: context.sceneIndex });
  const episode = document.episodes.find(item => item.episodeIndex === context.episodeIndex);
  if (!episode) fail('EPISODE_REPAIR_SOURCE_INVALID', '候选修订补证剧集不存在');
  const quote = locateKeyEvidence({ document, episode, quote: context });
  if (context.sourceFingerprint && context.sourceFingerprint !== document.sourceFingerprint
    || context.sourceSpan && jsonSha256(context.sourceSpan) !== jsonSha256(quote.sourceSpan)) {
    fail('EPISODE_REPAIR_SOURCE_INVALID', '候选修订补证与冻结原文位置不一致');
  }
  return { ...quote, episodeIndex: episode.episodeIndex, sourceFingerprint: document.sourceFingerprint };
});

// Called under the existing matching run fence. A request is immutable and does
// not change the candidate snapshot; replaying its operation cannot grant work.
export async function requestEpisodeCandidateRepair({ projectRoot, document, episodeIndex, operationId,
  candidateIds = [], categories = [], reason, sourceContexts = [], expectedRevisionId = null,
  verifiedHistoricalContexts = [], historicalAuthority = null, commit = operation => operation(), mergeBinding = null }) {
  if (!episodeOperationIdIsValid(operationId) || !document?.episodes?.some(episode => episode.episodeIndex === episodeIndex)
    || document.phase !== 'frozen' || typeof reason !== 'string' || !reason.trim()
    || !Array.isArray(candidateIds) || !Array.isArray(categories) || !Array.isArray(sourceContexts)
    || candidateIds.some(id => typeof id !== 'string' || !id)
    || categories.some(category => !episodeExtractionTasks(CURRENT_EPISODE_SCHEMA_VERSION).includes(category))) {
    fail('EPISODE_REPAIR_REQUEST_INVALID', '候选局部修订请求无效');
  }
  const path = requestPath(projectRoot, episodeIndex, operationId);
  const existing = await readCandidateRevisionJson(projectRoot, path);
  const historical = await prepareHistoricalRepairContexts({ contexts: verifiedHistoricalContexts,
    authority: historicalAuthority, document, previousRequest: existing });
  const input = { episodeIndex, operationId, sourceFingerprint: document.sourceFingerprint,
    candidateIds: unique(candidateIds).sort(), categories: unique(categories).sort(), reason: reason.trim(),
    sourceContexts: canonicalContexts(sourceContexts, document), ...historical, expectedRevisionId, mergeBinding };
  if (existing) {
    if (existing.inputHash !== jsonSha256(input) && (existing.inputHash !== jsonSha256({ ...input, mergeBinding: existing.mergeBinding })
      || !await isRecordedRepairContinuation({ projectRoot, document, previous: existing.mergeBinding, next: mergeBinding }))) {
      fail('EPISODE_REPAIR_OPERATION_CONFLICT', '同一修订操作不能绑定其他请求');
    }
    return existing;
  }
  const revision = await readEpisodeCandidateRevision(projectRoot, episodeIndex, document);
  if (expectedRevisionId !== null && expectedRevisionId !== (revision?.revisionId ?? null)) {
    fail('EPISODE_REPAIR_SNAPSHOT_CONFLICT', '候选修订的前序快照已经改变');
  }
  const result = revision?.result ?? await readEpisodeCandidateResult(projectRoot, episodeIndex, document);
  if (!result) fail('EPISODE_REPAIR_REQUIRES_COMPLETED_EPISODE', '局部修订必须基于已经完成的单集');
  const published = await new MergePartitionStore(projectRoot).readCommittedChain();
  if (published.some(partition => partition.candidateReceiptHashes.some(receipt => receipt.episodeIndex === episodeIndex))) {
    fail('EPISODE_REPAIR_ALREADY_PUBLISHED', '已发布分区的候选只能留存原收据，不能启动本轮局部修订');
  }
  const selected = candidateIds.map(id => result.candidates.find(candidate => candidate.candidateId === id));
  if (selected.some(candidate => !candidate)) fail('EPISODE_REPAIR_REQUEST_INVALID', '局部修订涉及当前快照以外的候选');
  const affectedCategories = episodeExtractionTasks(CURRENT_EPISODE_SCHEMA_VERSION)
    .filter(category => categories.includes(category) || selected.some(candidate => taskFor(candidate.category) === category));
  if (!affectedCategories.length) fail('EPISODE_REPAIR_REQUEST_INVALID', '局部修订必须指定候选或原提取分工');
  const body = { protocolVersion: 1, ...input, inputHash: jsonSha256(input),
    previousRevisionId: revision?.revisionId ?? null, previousResultHash: jsonSha256(result), affectedCategories };
  const request = { ...body, repairId: jsonSha256(body) };
  await commit(() => writeCandidateRevisionJson(projectRoot, path, request, { immutable: true }));
  return request;
}

async function readPrompts(sharedAssetsRoot) {
  const tasks = await Promise.all(episodeExtractionTasks(CURRENT_EPISODE_SCHEMA_VERSION).map(async category => [category,
    await readScreenplayAgentPrompt({ sharedAssetsRoot, task: 'candidate', category })]));
  const parent = await readScreenplayAgentPrompt({ sharedAssetsRoot, task: 'episode_parent' });
  return { parent, tasks: Object.fromEntries(tasks), fingerprints: {
    parent: hashText(parent), tasks: Object.fromEntries(tasks.map(([category, prompt]) => [category, hashText(prompt)]))
  } };
}

const originalEvidence = candidates => {
  const quotes = new Map();
  const visit = value => {
    if (!value || typeof value !== 'object') return;
    if (value.sourceSpan && typeof value.text === 'string') quotes.set(jsonSha256(value), structuredClone(value));
    for (const entry of Object.values(value)) if (entry && typeof entry === 'object') visit(entry);
  };
  candidates.forEach(visit);
  return [...quotes.values()];
};

export async function runEpisodeCandidateRepair({ projectId = null, projectRoot, document, request,
  episodeCandidateResults = null, runEpisodeSession, sharedAssetsRoot = BUNDLED_SCREENPLAY_PROMPT_ROOT, control = {},
  revalidateStoredReceipt = false }) {
  if (typeof runEpisodeSession !== 'function') throw new TypeError('局部修订需要原生单集会话执行端口');
  const stored = await readCandidateRevisionJson(projectRoot, requestPath(projectRoot, request.episodeIndex, request.operationId));
  if (!stored || jsonSha256(stored) !== jsonSha256(request)) fail('EPISODE_REPAIR_REQUEST_INVALID', '必须执行原持久修订请求');
  const commit = control.commit ?? (async operation => { await control.assertCanStart?.(); return operation(); });
  return withEpisodeExtractionClaim(projectRoot, request.episodeIndex, request.operationId, async () => {
    let completed = await readCandidateRevisionJson(projectRoot,
      join(candidateRevisionEpisodeRoot(projectRoot, request.episodeIndex), `${request.repairId}.json`));
    const current = await readEpisodeCandidateRevision(projectRoot, request.episodeIndex, document);
    if (completed) {
      completed = await readEpisodeCandidateRevision(projectRoot, request.episodeIndex, document, request.repairId);
      if ((current?.revisionId ?? null) === request.previousRevisionId) {
        await commit(() => publishEpisodeCandidateRevision(projectRoot, completed, document));
      } else if (current?.revisionId !== request.repairId) {
        fail('EPISODE_REPAIR_SNAPSHOT_CONFLICT', '旧修订不能替换较新的候选快照');
      }
      return projectRepairResult(projectRoot, document, completed, episodeCandidateResults);
    }
    if ((await new MergePartitionStore(projectRoot).readCommittedChain())
      .some(partition => partition.candidateReceiptHashes.some(receipt => receipt.episodeIndex === request.episodeIndex))) {
      fail('EPISODE_REPAIR_ALREADY_PUBLISHED', '已经发布的候选不能通过早先登记的请求再次修订');
    }
    // A new request ID cannot bypass an unfinished family's failure budget or
    // an unknown native turn. Resume/grant the original request first.
    const root = candidateRevisionEpisodeRoot(projectRoot, request.episodeIndex);
    let pendingNames = [];
    try { pendingNames = await readdir(join(root, 'pending')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    for (const name of pendingNames.filter(name => /^[a-f0-9]{64}\.json$/u.test(name) && name !== `${request.repairId}.json`)) {
      if (await readCandidateRevisionJson(projectRoot, join(root, name))) continue;
      const other = await readCandidateRevisionJson(projectRoot, join(root, 'pending', name));
      if (other?.state?.sourceFingerprint === document.sourceFingerprint) {
        fail('EPISODE_REPAIR_PENDING_CONFLICT', '该集仍有未完成修订，必须接续原请求及其预算');
      }
    }
    if ((current?.revisionId ?? null) !== request.previousRevisionId) fail('EPISODE_REPAIR_SNAPSHOT_CONFLICT', '修订前序已经改变');
    const previous = current?.result ?? await readEpisodeCandidateResult(projectRoot, request.episodeIndex, document);
    if (jsonSha256(previous) !== request.previousResultHash) fail('EPISODE_REPAIR_SNAPSHOT_CONFLICT', '修订来源候选发生变化');
    const path = statePath(projectRoot, request);
    let pending = await readCandidateRevisionJson(projectRoot, path);
    if (pending) assertCurrentRepairState(pending.state);
    if (pending && (pending.repairId !== request.repairId || !pending.prompts?.parent
      || pending.prompts.fingerprints.parent !== hashText(pending.prompts.parent)
      || Object.entries(pending.prompts.tasks).some(([category, prompt]) => pending.prompts.fingerprints.tasks[category] !== hashText(prompt))
      || jsonSha256(pending.bindingsByCategory) !== jsonSha256(buildEpisodeRepairSourceBindings(previous, request.previousRevisionId)))) {
      fail('EPISODE_CANDIDATE_REVISION_INVALID', '未完成修订的冻结规则或操作绑定无效');
    }
    if (!pending) {
      if (revalidateStoredReceipt) fail('EPISODE_RECEIPT_REVALIDATION_INVALID', '原回执重验证不能新建修订执行');
      const prompts = await readPrompts(sharedAssetsRoot);
      const state = structuredClone(current?.state ?? await readEpisodeExtractionState(projectRoot, request.episodeIndex, document));
      if (!state || state.status !== 'succeeded' || state.protocolVersion !== 4
        || state.categories.some(entry => !entry.response?.threadId || !entry.response?.turnId || !entry.response.output)) {
        fail('EPISODE_REPAIR_RECEIPTS_REQUIRED', '局部修订需要完整原四组回执与父复核记录');
      }
      assertCurrentRepairState(state);
      if (state.semanticReworkRounds >= 2) throw Object.assign(new Error('该集已用完两轮语义返工，局部修订不能清零额度'), {
        code: 'EPISODE_SEMANTIC_REWORK_EXHAUSTED', retriesExhausted: true, outcomeUnknown: false
      });
      const resume = state.session.answerTransportVersion === EPISODE_ANSWER_TRANSPORT_VERSION
        && jsonSha256(state.session.ruleFingerprints) === jsonSha256(prompts.fingerprints);
      const previousSession = structuredClone(state.session);
      if (!resume) state.session = { parentThreadId: null, turns: [], children: [],
        derivedFrom: { parentThreadId: previousSession.parentThreadId, repairId: request.repairId } };
      state.repairId = request.repairId;
      state.semanticReworkRounds += 1;
      state.reviewPending = true;
      state.lastFailure = null;
      for (const entry of state.categories) {
        if (request.affectedCategories.includes(entry.category)) {
          entry.status = 'pending'; entry.checkpoint = null; entry.candidates = [];
          entry.instruction = `${request.reason}\n${JSON.stringify({ candidateIds: request.candidateIds,
            sourceContexts: request.sourceContexts, verifiedHistoricalContexts: request.verifiedHistoricalContexts ?? [],
            historicalUsage: '历史补证只解释身份反证；所有候选与sourceDispositions的原文引用仍必须来自当前单集。' })}`;
          delete entry.retainedReceipt;
          delete entry.receiptRevalidation;
        } else entry.retainedReceipt = true;
      }
      transitionEpisodeAggregateState(state, { status: 'running', mergeReadiness: 'not_ready' });
      pending = { repairId: request.repairId, mergeBinding: request.mergeBinding, prompts, previousSession, parentMode: resume ? 'resume' : 'derived', state,
        bindingsByCategory: buildEpisodeRepairSourceBindings(previous, request.previousRevisionId), result: null };
      await commit(() => writeCandidateRevisionJson(projectRoot, path, pending));
    }
    const storage = {
      readState: async () => pending.state,
      readResult: async () => pending.result,
      writeState: async (_, state) => {
        pending.state = validateEpisodeExtractionState(state, document, request.episodeIndex);
        await writeCandidateRevisionJson(projectRoot, path, pending);
        return structuredClone(pending.state);
      },
      writeResult: async (_, result) => {
        pending.result = validateEpisodeCandidateResult(result, document, request.episodeIndex);
        await writeCandidateRevisionJson(projectRoot, path, pending);
        return structuredClone(pending.result);
      }
    };
    let output;
    if (revalidateStoredReceipt) {
      pending = await revalidatePendingEpisodeReceipt({ projectId, document, request, pending, runEpisodeSession });
      await commit(() => writeCandidateRevisionJson(projectRoot, path, pending));
      output = pending.result;
    } else output = await extractEpisodeCandidates({ projectId, projectRoot, document, episodeIndex: request.episodeIndex,
      operationId: pending.state.operationId, storage, commit,
      authorizeCategoryAttempt: async () => control.assertCanStart?.(),
      recordInvocationIdentity: control.recordInvocationIdentity ?? (async () => {}),
      repairContext: { repairId: request.repairId, parentMode: pending.parentMode,
        previousParentThreadId: pending.previousSession.parentThreadId, candidateIds: request.candidateIds,
        reason: request.reason, sourceContexts: request.sourceContexts,
        verifiedHistoricalContexts: request.verifiedHistoricalContexts ?? [], historicalBinding: request.historicalBinding ?? null,
        bindingsByCategory: pending.bindingsByCategory },
      runEpisodeSession: async invocation => {
        const input = { ...invocation, prompt: pending.prompts.parent,
          tasks: invocation.tasks.map(task => ({ ...task, prompt: pending.prompts.tasks[task.category] })) };
        return runEpisodeSession(input);
      }
    });
    if (output.status !== 'succeeded') throw blocked(output);
    const executedCategories = pending.state.categories.filter(category => category.retainedReceipt !== true).map(category => category.category);
    for (const category of executedCategories) validateEpisodeRepairSourceDispositions({
      output: pending.state.categories.find(entry => entry.category === category).response.output,
      bindings: pending.bindingsByCategory[category], episode: document.episodes.find(episode => episode.episodeIndex === request.episodeIndex), document
    });
    const affected = candidate => executedCategories.includes(taskFor(candidate.category));
    const oldAffected = previous.candidates.filter(affected);
    const oldLineage = current?.lineageByCandidateId ?? Object.fromEntries(previous.candidates.map(candidate => [candidate.candidateId, [candidate.candidateId]]));
    const origins = unique(oldAffected.flatMap(candidate => oldLineage[candidate.candidateId] ?? [candidate.candidateId]));
    const byCanonicalId = new Map(previous.candidates.map(candidate => [candidate.candidateId, candidate]));
    const result = structuredClone(output);
    const lineageByCandidateId = {};
    for (const candidate of result.candidates) {
      const old = byCanonicalId.get(candidate.candidateId);
      if (affected(candidate)) {
        candidate.revisionId = request.repairId;
        lineageByCandidateId[candidate.candidateId] = origins.length ? origins : [`episode:${request.episodeIndex}:${taskFor(candidate.category)}`];
      } else {
        const { revisionId: oldRevision, ...oldValue } = old ?? {};
        if (!old || jsonSha256(oldValue) !== jsonSha256(candidate)) {
          fail('EPISODE_REPAIR_RETAINED_CHANGED', '局部修订不能暗改未执行分工的候选');
        }
        candidate.candidateId = old.candidateId;
        if (oldRevision) candidate.revisionId = oldRevision;
        lineageByCandidateId[candidate.candidateId] = oldLineage[old.candidateId];
      }
    }
    const changedCandidateIds = result.candidates.filter(affected).map(candidate => candidate.candidateId);
    const record = { protocolVersion: 1, revisionId: request.repairId, episodeIndex: request.episodeIndex,
      sourceFingerprint: document.sourceFingerprint, previousRevisionId: request.previousRevisionId,
      request, result, resultSha256: jsonSha256(result), state: pending.state, parentMode: pending.parentMode,
      previousSession: pending.previousSession, executedCategories, sourceEvidence: originalEvidence(oldAffected), lineageByCandidateId,
      ...(pending.receiptRevalidation ? { receiptRevalidation: pending.receiptRevalidation } : {}),
      // This conservative ancestry map is NOT a semantic identity decision.
      replacements: Object.fromEntries(oldAffected.map(candidate => [candidate.candidateId, changedCandidateIds])),
      supersededCandidateIds: oldAffected.map(candidate => candidate.candidateId), changedCandidateIds };
    await commit(() => publishEpisodeCandidateRevision(projectRoot, record, document));
    return projectRepairResult(projectRoot, document, record, episodeCandidateResults);
  });
}

// Explicit, read-only native recovery after a host transport/parser correction.
// It keeps the original repair ID and never grants attempts or semantic waves.
export const revalidateEpisodeCandidateRepairReceipt = options => runEpisodeCandidateRepair({ ...options, revalidateStoredReceipt: true });

async function projectRepairResult(projectRoot, document, record, existing) {
  const episodeCandidateResults = existing ? existing.map(result => result.episodeIndex === record.episodeIndex
    ? structuredClone(record.result) : result) : await readEpisodeCandidateResults(projectRoot, document);
  if (!episodeCandidateResults.some(result => result.episodeIndex === record.episodeIndex)) {
    episodeCandidateResults.push(structuredClone(record.result));
    episodeCandidateResults.sort((left, right) => left.episodeIndex - right.episodeIndex);
  }
  return { status: 'succeeded', revisionId: record.revisionId, episodeCandidateResults,
    lineageByCandidateId: record.lineageByCandidateId, replacements: record.replacements,
    changedCandidateIds: record.changedCandidateIds, supersededCandidateIds: record.supersededCandidateIds };
}

export async function grantEpisodeCandidateRepairRetries({ projectRoot, document, request, operationId,
  commit = operation => operation() }) {
  return withEpisodeExtractionClaim(projectRoot, request.episodeIndex, operationId, async () => {
    const path = statePath(projectRoot, request), pending = await readCandidateRevisionJson(projectRoot, path);
    if (!pending || pending.repairId !== request.repairId) fail('EPISODE_REPAIR_REQUEST_INVALID', '局部修订尚无失败执行记录');
    pending.state = validateEpisodeExtractionState(transitionEpisodeDisposition(pending.state,
      { operationId, disposition: 'retry' }), document, request.episodeIndex);
    await commit(() => writeCandidateRevisionJson(projectRoot, path, pending));
    return pending.state;
  });
}

export async function grantPendingEpisodeCandidateRepairRetries({ projectRoot, document, operationId, mergeOperationId = null }) {
  for (const episode of document.episodes) {
    const root = join(candidateRevisionEpisodeRoot(projectRoot, episode.episodeIndex), 'pending');
    let names;
    try { names = await readdir(root); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    for (const name of names.filter(name => /^[a-f0-9]{64}\.json$/u.test(name))) {
      const pending = await readCandidateRevisionJson(projectRoot, join(root, name));
      if (pending?.state?.status !== 'waiting_user_disposition'
        || pending.state.sourceFingerprint !== document.sourceFingerprint
        || mergeOperationId && pending.mergeBinding?.operationId !== mergeOperationId
        || pending.state.lastFailure?.code === 'EPISODE_SEMANTIC_REWORK_EXHAUSTED') continue;
      const state = validateEpisodeExtractionState(pending.state, document, episode.episodeIndex);
      pending.state = transitionEpisodeDisposition(state, { operationId, disposition: 'retry' });
      await writeCandidateRevisionJson(projectRoot, join(root, name), pending);
    }
  }
}
