import { closedJsonCodexOptions } from '../codex-sdk-options.mjs';
import { createHash } from 'node:crypto';
import { parseOutput, turnFailureDetails, isTurnExecutionSettled as executionSettled } from './codex-turn-contracts.mjs';
import { episodeEvidenceTransport, EPISODE_ANSWER_TRANSPORT_VERSION } from './episode-evidence-transport.mjs';
import { episodeAnswerCorrection } from './episode-answer-correction.mjs';
import { validateEpisodeReview, EPISODE_REVIEW_INSTRUCTIONS } from './episode-review-contract.mjs';

const terminal = (turn) => turn && ['completed', 'failed', 'interrupted'].includes(turn.status);
const finalText = (turn) => turn.items.filter(item => item.type === 'agentMessage'
  && item.phase !== 'commentary').at(-1)?.text ?? '';
const receiptReady = (thread, turn) => executionSettled(thread, turn)
  && !(turn.status === 'completed' && !finalText(turn).trim())
  && !(thread.status?.type === 'active' && turn.status === 'interrupted');
const identityKey = ({ threadId, turnId }) => `${threadId}\0${turnId}`;
const errorWith = (code, message, detail = {}) => Object.assign(new Error(message), { code, ...detail });
const promptHash = text => createHash('sha256').update(text, 'utf8').digest('hex');

export async function readNativeEpisodeFamily(client, parentThreadId) {
  const children = [];
  let cursor;
  do {
    const page = await client.listThreads({ ancestorThreadId: parentThreadId, limit: 100,
      ...(cursor ? { cursor } : {}) });
    children.push(...page.data);
    cursor = page.nextCursor;
  } while (cursor);
  return Promise.all(children.map(async (child) => (await client.readThread(child.id, { includeTurns: true })).thread));
}

export async function interruptNativeEpisodeFamily(client, parentThreadId) {
  const known = new Map();
  const requested = new Set();
  const interruptOnce = async (threadId, turnId) => {
    const key = identityKey({ threadId, turnId });
    if (requested.has(key)) return;
    requested.add(key);
    await client.interruptTurn(threadId, turnId).catch(() => {});
  };
  let readFailures = 0;
  for (let pass = 0; pass < 40; pass += 1) {
    let parent;
    let descendants;
    try {
      parent = (await client.readThread(parentThreadId, { includeTurns: true })).thread;
      // Stop parent dispatch first, then include any child created while it stopped.
      for (const turn of parent.turns.filter(turn => !executionSettled(parent, turn))) {
        await interruptOnce(parent.id, turn.id);
      }
      descendants = await readNativeEpisodeFamily(client, parentThreadId);
    } catch (error) {
      if (readFailures++ >= 5 || pass === 39) throw error;
      await new Promise(resolve => setTimeout(resolve, Math.min(1000 * 2 ** (readFailures - 1), 10_000)));
      continue;
    }
    const family = [parent, ...descendants];
    for (const thread of family) for (const turn of thread.turns) {
      const value = { threadId: thread.id, turnId: turn.id,
        status: executionSettled(thread, turn) ? 'terminal_reconciled' : 'outcome_unknown',
        ...(executionSettled(thread, turn) ? { turnStatus: turn.status } : {}) };
      known.set(identityKey(value), value);
      if (!executionSettled(thread, turn)) await interruptOnce(thread.id, turn.id);
    }
    if ([...known.values()].every(value => value.status === 'terminal_reconciled')) return [...known.values()];
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  return [...known.values()];
}

// Each invocation is one turn of the SAME episode parent. Only the model creates
// children; the host reads their native ancestry and exact terminal outputs.
export async function runNativeEpisodeSession({ client, cwd, runtime, invocation, activeTurn }) {
  if (!Array.isArray(invocation.tasks) || !invocation.tasks.length || !invocation.prompt?.trim()) {
    throw new TypeError('native episode session requires task inputs and its editable parent prompt');
  }
  const base = closedJsonCodexOptions({}).config;
  const recordSession = invocation.recordSession;
  const recordIdentity = invocation.recordInvocationIdentity;
  if (typeof recordSession !== 'function' || typeof recordIdentity !== 'function') {
    throw new TypeError('native episode session requires durable session and turn recording');
  }
  const session = structuredClone(invocation.session ?? { parentThreadId: null, turns: [], children: [] });
  if (session.parentThreadId && session.answerTransportVersion !== EPISODE_ANSWER_TRANSPORT_VERSION) {
    throw errorWith('SCREENPLAY_RULES_CHANGED', '本集旧答卷传输约定已更换，请重新分析；原答卷继续保留');
  }
  session.answerTransportVersion = EPISODE_ANSWER_TRANSPORT_VERSION;
  const transports = new Map(invocation.tasks.map(task => [task.category, episodeEvidenceTransport(task.outputSchema)]));
  const ruleFingerprints = { parent: promptHash(invocation.prompt),
    tasks: Object.fromEntries(invocation.tasks.map(task => [task.category, promptHash(task.prompt)])) };
  if (session.ruleFingerprints && JSON.stringify(session.ruleFingerprints) !== JSON.stringify(ruleFingerprints)) {
    throw errorWith('SCREENPLAY_RULES_CHANGED', '本集读取的 MD 已修改，请重新分析以应用新规则；旧答卷继续保留');
  }
  session.ruleFingerprints = ruleFingerprints;
  const recorded = new Set([...session.turns, ...session.children.flatMap(child => child.turns)]
    .map(identityKey));
  const previousTurns = new Map(session.children.map(child => [child.agentPath, child.turns.at(-1)?.turnId]));
  const reconciling = invocation.reconcile === true;
  // Save the exact base BEFORE dispatch. Child observation can publish a new
  // response while the parent is still running; recovery must not edit that
  // new response a second time or substitute it for the original base.
  if (!reconciling) session.correctionBaselines = invocation.candidateRepair ? {} : Object.fromEntries(
    (invocation.correctionBaselines ?? []).filter(base => invocation.tasks.some(task => task.category === base.category && task.execute !== false))
      .map(base => [base.category, structuredClone(base.output)]));
  const corrections = new Map(invocation.tasks.filter(task => session.correctionBaselines?.[task.category])
    .map(task => [task.category, episodeAnswerCorrection(task.outputSchema, session.correctionBaselines[task.category])]));
  if (!reconciling) session.reviewAcceptedResults = (invocation.acceptedResults ?? [])
    .filter(result => JSON.stringify(result.ruleFingerprints) === JSON.stringify(ruleFingerprints));
  const revalidation = invocation.receiptRevalidation;
  if (revalidation && (!reconciling || session.pendingDispatch || !session.parentThreadId
    || revalidation.parent.threadId !== session.parentThreadId
    || revalidation.parent.turnId !== session.turns.at(-1)?.turnId)) {
    throw errorWith('EPISODE_RECEIPT_REVALIDATION_INVALID', '原回执重验证只能读取已登记的原父子终态');
  }
  const assertActive = () => {
    if (activeTurn.controller.signal.aborted) throw activeTurn.controller.signal.reason;
  };
  assertActive();
  if (session.parentThreadId) {
    const existing = (await client.readThread(session.parentThreadId, { includeTurns: true })).thread;
    const children = await readNativeEpisodeFamily(client, session.parentThreadId);
    if (!reconciling && [existing, ...children].some(thread => thread.turns.some(turn => !executionSettled(thread, turn)))) {
      throw errorWith('EPISODE_SESSION_OUTCOME_UNKNOWN', '本集仍有终态未确认的父子任务，须先对账', { outcomeUnknown: true });
    }
    if (reconciling) {
      const knownTurnIds = new Set(session.turns.map(turn => turn.turnId));
      const unresolved = session.pendingDispatch
        ? existing.turns.filter(turn => !knownTurnIds.has(turn.id)).at(-1)
        : existing.turns.at(-1);
      if (!unresolved) throw errorWith('EPISODE_SESSION_OUTCOME_UNKNOWN', '暂不能证明上次单集请求是否开始，保留原会话等待对账', { outcomeUnknown: true });
      if (revalidation && (unresolved.id !== revalidation.parent.turnId || unresolved.status !== 'completed'
        || !receiptReady(existing, unresolved))) throw errorWith('EPISODE_RECEIPT_REVALIDATION_INVALID', '原父审核回执已改变或未终态');
      activeTurn.turnId = unresolved.id;
    } else await client.resumeThread(session.parentThreadId);
  } else {
    const created = await (activeTurn.pendingRequest = client.startThread({ cwd, approvalPolicy: 'never', sandbox: 'read-only',
      ...(runtime?.model ? { model: runtime.model } : {}),
      config: { ...base, mcp_servers: {}, agents: { enabled: true, max_concurrent_threads_per_session: 4, max_depth: 1 },
        features: { ...base.features, multi_agent: true, multi_agent_v2: true } } }));
    session.parentThreadId = created.thread.id;
    activeTurn.threadId = created.thread.id;
    await recordSession(structuredClone(session));
  }
  activeTurn.threadId = session.parentThreadId;
  activeTurn.nativeFamily = true;
  const recordTurn = async (threadId, turn, agentPath = null) => {
    const identity = { threadId, turnId: turn.id };
    if (!recorded.has(identityKey(identity))) {
      await recordIdentity(identity);
      recorded.add(identityKey(identity));
    }
    let turns = session.turns;
    if (agentPath !== null) {
      let child = session.children.find(value => value.threadId === threadId);
      if (!child) {
        child = { threadId, parentThreadId: session.parentThreadId, agentPath, turns: [] };
        session.children.push(child);
      }
      turns = child.turns;
    }
    const entry = { ...identity, status: turn.status };
    const index = turns.findIndex(value => value.turnId === turn.id);
    if (index === -1) turns.push(entry); else turns[index] = entry;
  };
  const childResult = (task, child) => {
    const turn = child.turns.at(-1);
    const identity = { threadId: child.id, turnId: turn?.id };
    if (!terminal(turn) || turn.status !== 'completed') return { category: task.category, ...identity,
      error: turnFailureDetails(turn?.error ?? { message: `子任务状态：${turn?.status ?? 'unknown'}` }) };
    try {
      return { category: task.category, ...identity, output: (corrections.get(task.category) ?? transports.get(task.category)).restore(parseOutput(finalText(turn))),
        ...(revalidation ? { rawOutputSha256: promptHash(finalText(turn)) } : {}),
        promptSha256: ruleFingerprints.tasks[task.category],
        toolCalls: turn.items.filter(item => !['userMessage', 'agentMessage', 'reasoning', 'contextCompaction'].includes(item.type)) };
    } catch (error) { return { category: task.category, ...identity, error: { code: 'EPISODE_AGENT_OUTPUT_INVALID', message: error.message } }; }
  };
  const observeFamily = async () => {
    let parent;
    let children;
    for (let readAttempt = 0; ; readAttempt += 1) {
      assertActive();
      try {
        parent = (await client.readThread(session.parentThreadId, { includeTurns: true })).thread;
        children = await readNativeEpisodeFamily(client, session.parentThreadId);
        break;
      } catch (error) {
        if (readAttempt >= 5) throw Object.assign(error, { outcomeUnknown: true });
        // A just-created live thread can precede its readable rollout metadata.
        // Retry observation of the same IDs; never dispatch another turn here.
        await new Promise(resolve => setTimeout(resolve, Math.min(1000 * 2 ** readAttempt, 10_000)));
      }
    }
    for (const turn of parent.turns) await recordTurn(parent.id, turn);
    if (revalidation) {
      const parentTurn = parent.turns.at(-1);
      if (parent.id !== revalidation.parent.threadId || parentTurn?.id !== revalidation.parent.turnId
        || !receiptReady(parent, parentTurn) || parentTurn.status !== 'completed'
        || revalidation.parent.rawOutputSha256 && revalidation.parent.rawOutputSha256 !== promptHash(finalText(parentTurn))) {
        throw errorWith('EPISODE_RECEIPT_REVALIDATION_INVALID', '原父审核回执与重验证登记不一致');
      }
      for (const expected of revalidation.children) {
        const matches = children.filter(child => child.id === expected.threadId
          && child.source?.subAgent?.thread_spawn?.agent_path === `/root/${expected.category}`);
        const child = matches[0], turn = child?.turns.at(-1);
        if (matches.length !== 1 || turn?.id !== expected.turnId || turn.status !== 'completed' || !receiptReady(child, turn)
          || expected.rawOutputSha256 && expected.rawOutputSha256 !== promptHash(finalText(turn))) {
          throw errorWith('EPISODE_RECEIPT_REVALIDATION_INVALID', '原分类回执与重验证登记不一致');
        }
      }
    }
    for (const child of children) {
      const source = child.source?.subAgent?.thread_spawn;
      if (child.parentThreadId !== parent.id || source?.depth !== 1 || !source.agent_path) {
        throw errorWith('EPISODE_NATIVE_ANCESTRY_INVALID', '单集子任务原生归属不符合一层父子关系');
      }
      for (const turn of child.turns) await recordTurn(child.id, turn, source.agent_path);
    }
    await recordSession(structuredClone(session));
    for (const child of children) {
      const task = invocation.tasks.find(task => child.source.subAgent.thread_spawn.agent_path === `/root/${task.category}`);
      if (task?.execute !== false && task && receiptReady(child, child.turns.at(-1))
        && (reconciling || previousTurns.get(`/root/${task.category}`) !== child.turns.at(-1)?.id)) {
        await invocation.onChildResult?.(childResult(task, child));
      }
    }
    return { parent, children };
  };
  const payload = {
    episodeIndex: invocation.episodeIndex, sourceFingerprint: invocation.sourceFingerprint,
    episode: invocation.episode, tasks: invocation.tasks.map(task => ({ ...task,
      outputSchema: (corrections.get(task.category) ?? transports.get(task.category)).schema,
      ...(corrections.has(task.category) ? { correction: {
        baselineSha256: corrections.get(task.category).baselineSha256,
        baseline: corrections.get(task.category).baseline
      } } : {}) })),
    previousChildren: session.children.map(({ agentPath }) => agentPath),
    retainedResults: (invocation.retainedResults ?? []).filter(result => !corrections.has(result.category)).map(result => ({ ...result,
      output: transports.get(result.category).project(result.output) })),
    semanticReworkRound: invocation.semanticReworkRound ?? 0,
    semanticReworkLimit: invocation.semanticReworkLimit ?? 2,
    ...(invocation.manualRetry ? { retryAuthorization:
      '用户已明确点击继续，只授权重试一次。保留成功答卷，只执行 tasks 中标记 execute 的部分；本轮仍有错误就报告原因并停止，等待用户决定。' } : {}),
    reviewInstructions: EPISODE_REVIEW_INSTRUCTIONS,
    parentReviewFeedback: invocation.parentReviewFeedback ?? null,
    acceptedResults: session.reviewAcceptedResults ?? [],
    ...(invocation.candidateRepair ? { candidateRepair: invocation.candidateRepair } : {})
  };
  let wake = null;
  const unsubscribe = client.subscribeNotifications({}, () => wake?.());
  let observation;
  let unavailableReceipts = 0;
  try {
    assertActive();
    if (!reconciling) {
      session.pendingDispatch = true;
      await recordSession(structuredClone(session));
      assertActive();
      activeTurn.dispatchAttempted = true;
      const started = await (activeTurn.pendingRequest = client.startTurn({ threadId: session.parentThreadId,
        input: [{ type: 'text', text: `${invocation.prompt}\n\n${JSON.stringify(payload)}` }],
        ...(runtime?.reasoningEffort ? { effort: runtime.reasoningEffort } : {}) }));
      activeTurn.turnId = started.turn.id;
      await recordTurn(session.parentThreadId, started.turn);
    }
    session.pendingDispatch = false;
    await recordSession(structuredClone(session));
    while (true) {
      assertActive();
      observation = await observeFamily();
      const parentTurn = observation.parent.turns.find(turn => turn.id === activeTurn.turnId);
      if (terminal(parentTurn)) {
        const ready = receiptReady(observation.parent, parentTurn)
          && observation.children.every(child => child.turns.every(terminal) && receiptReady(child, child.turns.at(-1)));
        if (ready) { activeTurn.terminal = true; activeTurn.receiptPending = false; break; }
        activeTurn.receiptPending = true;
        if (++unavailableReceipts >= 6) throw errorWith('EPISODE_CHILD_OUTCOME_UNKNOWN',
          '父子任务的完整回执尚未齐备，保留原会话等待恢复', { outcomeUnknown: true });
      }
      await new Promise(resolve => {
        const timer = setTimeout(done, 1000);
        function done() { clearTimeout(timer); wake = null; activeTurn.controller.signal.removeEventListener('abort', done); resolve(); }
        wake = done;
        activeTurn.controller.signal.addEventListener('abort', done, { once: true });
      });
    }
  } finally { unsubscribe(); }
  const parentTurn = observation.parent.turns.find(turn => turn.id === activeTurn.turnId);
  const results = invocation.tasks.filter(task => task.execute !== false).map(task => {
    const matches = observation.children.filter(child => child.source.subAgent.thread_spawn.agent_path === `/root/${task.category}`);
    if (matches.length !== 1) return { category: task.category,
      error: { code: 'EPISODE_NATIVE_CHILD_MISSING', message: `缺少唯一的 ${task.category} 原生子任务` } };
    const child = matches[0];
    const turn = child.turns.at(-1);
    if (!reconciling && task.execute !== false && previousTurns.get('/root/' + task.category) === turn?.id) {
      return { category: task.category, error: { code: 'EPISODE_NATIVE_CHILD_NOT_EXECUTED', message: `${task.category} 没有新的原生执行轮次` } };
    }
    return childResult(task, child);
  });
  let review = null;
  let parentError = null;
  if (parentTurn.status !== 'completed') parentError = turnFailureDetails(parentTurn.error ?? { message: `主会话状态：${parentTurn.status}` });
  else {
    try {
      review = parseOutput(finalText(parentTurn));
      const answers = new Map([...(invocation.retainedResults ?? []), ...results]
        .filter(result => result.output).map(result => [result.category, result.output]));
      review = validateEpisodeReview(review, { tasks: invocation.tasks, episode: invocation.episode,
        acceptedCategories: (session.reviewAcceptedResults ?? []).filter(result => answers.has(result.category)
          && result.outputSha256 === promptHash(JSON.stringify(answers.get(result.category))))
          .map(result => result.category) });
    } catch (error) { review = null; parentError = { code: 'EPISODE_PARENT_REVIEW_INVALID', message: error.message }; }
  }
  return { session, results, review, parentError,
    ...(revalidation ? { parentReceipt: { threadId: observation.parent.id, turnId: parentTurn.id,
      rawOutputSha256: promptHash(finalText(parentTurn)) } } : {}) };
}
