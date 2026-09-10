import { fail } from './contracts.mjs';
import { episodeCandidateContext, episodeCandidateOutputSchema, jsonSha256 } from './episode-candidate-schema.mjs';
import { runEpisodeCategoryTurn } from './episode-category-turn.mjs';
import { episodeRepairOutputSchema } from './episode-repair-sources.mjs';
import { transitionEpisodeAggregateState, validateEpisodeExtractionState } from './episode-extraction-state.mjs';

const SHA = /^[a-f0-9]{64}$/u;
const invalid = message => fail('EPISODE_RECEIPT_REVALIDATION_INVALID', message);
const sameIdentity = (left, right) => left?.threadId === right?.threadId && left?.turnId === right?.turnId;

// This is host validation of the same completed answer, not another model
// attempt. The original failed attempt and its charged failure remain intact.
export async function revalidatePendingEpisodeReceipt({ projectId, document, request, pending, runEpisodeSession }) {
  const state = validateEpisodeExtractionState(pending.state, document, request.episodeIndex);
  if (pending.result) {
    if (state.status !== 'succeeded' || pending.receiptRevalidation?.repairId !== request.repairId
      || pending.receiptRevalidation.resultSha256 !== jsonSha256(pending.result)
      || jsonSha256(pending.result.checkpoints) !== jsonSha256(state.checkpoints)
      || jsonSha256(pending.result.candidates) !== jsonSha256(state.candidates)
      || pending.receiptRevalidation.requestSha256 !== jsonSha256(request)
      || pending.receiptRevalidation.sourceFingerprint !== document.sourceFingerprint
      || pending.receiptRevalidation.parserVersion !== 'evidence-reference-unique-exact-text-v1'
      || pending.receiptRevalidation.modelCalls !== 0
      || jsonSha256(pending.receiptRevalidation.ruleFingerprints) !== jsonSha256(pending.prompts.fingerprints)) {
      invalid('已恢复结果缺少同一原回执重验证证明');
    }
    return structuredClone(pending);
  }
  if (state.repairId !== request.repairId || state.disposition !== null || state.session.pendingDispatch
    || state.session.turns.at(-1)?.status !== 'completed') invalid('只支持原父会话已终态的未发布修订');
  const affected = state.categories.filter(entry => entry.retainedReceipt !== true);
  if (!affected.length || affected.some(entry => entry.status === 'succeeded'
    || entry.attempts.at(-1)?.status !== 'failed'
    || entry.attempts.at(-1)?.failure?.code !== 'EPISODE_AGENT_OUTPUT_INVALID'
    || entry.executionFailures < 1)) invalid('只支持有原解析失败记录的受影响分类');
  const children = affected.map(entry => {
    const last = entry.attempts.at(-1), child = state.session.children.find(child => child.threadId === last.threadId);
    if (child?.agentPath !== `/root/${entry.category}` || child.turns.at(-1)?.turnId !== last.turnId
      || child.turns.at(-1)?.status !== 'completed') invalid('分类解析失败与原生终态身份不一致');
    return { category: entry.category, threadId: last.threadId, turnId: last.turnId };
  });
  const parent = { threadId: state.session.parentThreadId, turnId: state.session.turns.at(-1).turnId };
  const episode = document.episodes.find(episode => episode.episodeIndex === request.episodeIndex);
  const known = new Map([...state.session.turns, ...state.session.children.flatMap(child => child.turns)]
    .map(identity => [`${identity.threadId}\0${identity.turnId}`, identity.status]));
  const round = await runEpisodeSession({ projectId, operationId: state.operationId, episodeIndex: request.episodeIndex,
    sourceFingerprint: document.sourceFingerprint, episode: episodeCandidateContext({ episode, normalizedText: document.normalizedText }),
    prompt: pending.prompts.parent, session: structuredClone(state.session), reconcile: true,
    receiptRevalidation: { parent, children },
    tasks: state.categories.map(entry => ({ category: entry.category, execute: entry.retainedReceipt !== true,
      instruction: entry.instruction, prompt: pending.prompts.tasks[entry.category],
      outputSchema: episodeRepairOutputSchema(episodeCandidateOutputSchema({ episodeIndex: request.episodeIndex,
        category: entry.category, sourceFingerprint: document.sourceFingerprint, version: state.schemaVersion }),
      pending.bindingsByCategory[entry.category]) })),
    retainedResults: state.categories.filter(entry => entry.retainedReceipt === true).map(entry => ({ category: entry.category,
      output: entry.response.output, receipt: { threadId: entry.response.threadId, turnId: entry.response.turnId,
        schemaId: entry.checkpoint.schemaId, promptSha256: entry.checkpoint.promptSha256 ?? null } })),
    recordSession: async session => {
      if (session.parentThreadId !== state.session.parentThreadId
        || [...session.turns, ...session.children.flatMap(child => child.turns)].some(identity =>
          known.get(`${identity.threadId}\0${identity.turnId}`) !== identity.status)) {
        invalid('重验证不能引入新的父子会话或尚未终态的执行');
      }
    },
    recordInvocationIdentity: async () => invalid('重验证禁止派发或记录新模型执行')
  });
  const accepted = round.review?.accepted;
  if (round.parentError || !sameIdentity(round.parentReceipt, parent) || !SHA.test(round.parentReceipt.rawOutputSha256 ?? '')
    || !Array.isArray(accepted) || accepted.length !== state.categories.length
    || new Set(accepted).size !== state.categories.length || state.categories.some(entry => !accepted.includes(entry.category))
    || round.review.rework?.length !== 0 || round.results?.length !== affected.length) invalid('原父审核没有完整接受四组原答卷');
  const proof = { protocolVersion: 1, kind: 'exact_native_receipt_revalidation', repairId: request.repairId,
    parserVersion: 'evidence-reference-unique-exact-text-v1', requestSha256: jsonSha256(request),
    sourceFingerprint: document.sourceFingerprint, ruleFingerprints: structuredClone(pending.prompts.fingerprints),
    parent: structuredClone(round.parentReceipt), children: [], modelCalls: 0 };
  for (const entry of affected) {
    const expected = children.find(child => child.category === entry.category);
    const responses = round.results.filter(response => response.category === entry.category), response = responses[0];
    if (responses.length !== 1 || response.error || !sameIdentity(response, expected)
      || response.promptSha256 !== pending.prompts.fingerprints.tasks[entry.category]
      || !SHA.test(response.rawOutputSha256 ?? '')) invalid('分类原回执身份、规则或原始答卷哈希不一致');
    const attempt = entry.attempts.at(-1);
    const result = await runEpisodeCategoryTurn({ document, episode, operationId: state.operationId,
      category: entry.category, attempt: attempt.attempt, schemaVersion: state.schemaVersion,
      repairBindings: pending.bindingsByCategory[entry.category],
      recordAttemptIdentity: async identity => { if (!sameIdentity(identity, expected)) invalid('不能重新绑定原失败执行'); },
      runCategoryTurn: async invocation => { await invocation.recordAttemptIdentity(response); return response; } });
    entry.status = 'succeeded'; entry.checkpoint = result.checkpoint; entry.candidates = result.candidates;
    entry.response = structuredClone(response); entry.instruction = null; entry.semanticIssue = false;
    entry.receiptRevalidation = { protocolVersion: 1, repairId: request.repairId, ...expected,
      rawOutputSha256: response.rawOutputSha256, outputSha256: jsonSha256(response.output),
      promptSha256: response.promptSha256, failedAttemptSha256: jsonSha256(attempt) };
    proof.children.push(structuredClone(entry.receiptRevalidation));
  }
  state.reviewPending = false;
  transitionEpisodeAggregateState(state, { status: 'succeeded', mergeReadiness: 'ready_with_candidates' });
  const result = { status: 'succeeded', operationId: state.operationId, episodeIndex: request.episodeIndex,
    sourceFingerprint: document.sourceFingerprint, episode: structuredClone(episode),
    checkpoints: state.categories.map(entry => entry.checkpoint), candidates: state.categories.flatMap(entry => entry.candidates) };
  proof.resultSha256 = jsonSha256(result);
  return { ...structuredClone(pending), state: validateEpisodeExtractionState(state, document, request.episodeIndex),
    result, receiptRevalidation: proof };
}
