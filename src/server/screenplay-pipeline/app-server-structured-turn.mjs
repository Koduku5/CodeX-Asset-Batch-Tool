import { bindAgentOutput } from '../agent-output-contract.mjs';
import { closedJsonCodexOptions } from '../codex-sdk-options.mjs';
import { assertStrictOutputSchema, canonicalPrompt, parseOutput, turnFailureDetails, toolCallFrom, isUnflushedAppServerSession, isTurnExecutionSettled } from './codex-turn-contracts.mjs';

const terminal = turn => turn && ['completed', 'failed', 'interrupted'].includes(turn.status);
const finalMessage = turn => turn?.items?.findLast(item => item.type === 'agentMessage' && item.phase !== 'commentary');
const unsettledProjection = (reading, turn) => turn?.status === 'completed' && !finalMessage(turn)
  || !isTurnExecutionSettled(reading.thread, turn);

export async function reconcileAppServerStructuredTurn({ client, threadId, turnId, outputSchema }) {
  const unknown = () => Object.assign(new Error('消解原任务的终态或完整答卷尚无法确认'), { outcomeUnknown: true, threadId, turnId });
  if (!threadId) throw unknown();
  let reading;
  try { reading = await client.readThread(threadId, { includeTurns: true }); }
  catch (error) { throw Object.assign(error, { outcomeUnknown: true, threadId, turnId }); }
  if (reading.thread.id !== threadId) throw unknown();
  const turns = reading.thread.turns ?? [];
  const turn = turnId ? turns.find(value => value.id === turnId) : turns.length === 1 ? turns[0] : null;
  if (!terminal(turn) || unsettledProjection(reading, turn)) throw unknown();
  return decodeStructuredTurn(turn, { threadId, turnId: turn.id }, outputSchema);
}

function decodeStructuredTurn(turn, identity, outputSchema) {
  if (turn.status !== 'completed') {
    const failure = turnFailureDetails(turn.error ?? { message: `Codex 任务状态：${turn.status}` });
    throw Object.assign(new Error(failure.message), identity, {
      code: failure.code ?? 'CODEX_AGENT_TURN_FAILED',
      ...(Number.isInteger(failure.status) ? { status: failure.status } : {}), outcomeUnknown: false
    });
  }
  const contract = bindAgentOutput(outputSchema, { constantFields: ['episodeIndex', 'category', 'sourceFingerprint'],
    nestedConstantFields: ['inputFingerprint', 'rulesFingerprint'] });
  const text = finalMessage(turn)?.text ?? '';
  let output;
  try { output = contract.restore(parseOutput(text)); }
  catch (error) { throw Object.assign(error, identity, { outcomeUnknown: false, turnStatus: 'completed_invalid' }); }
  const toolCalls = turn.items.filter(item => !['userMessage', 'agentMessage', 'reasoning', 'contextCompaction'].includes(item.type)).map(toolCallFrom);
  return Object.freeze({ ...identity, output, toolCalls: Object.freeze(toolCalls) });
}

export async function runAppServerStructuredTurn({ client, activeTurn, cwd, runtime, prompt, taskData, outputSchema, model, recordIdentity,
  recordThreadIdentity, recordDispatchIntent, localImagePaths = [] }) {
  assertStrictOutputSchema(outputSchema);
  const outputContract = bindAgentOutput(outputSchema, {
    constantFields: ['episodeIndex', 'category', 'sourceFingerprint'],
    nestedConstantFields: ['inputFingerprint', 'rulesFingerprint']
  });
  const assertActive = () => {
    if (activeTurn.controller.signal.aborted) throw activeTurn.controller.signal.reason;
  };
  assertActive();
  const created = await (activeTurn.pendingRequest = client.startThread({ cwd,
    ...(model ?? runtime?.model ? { model: model ?? runtime.model } : {}),
    approvalPolicy: 'never', sandbox: 'read-only',
    config: { ...closedJsonCodexOptions({}).config, mcp_servers: {}, agents: { enabled: false } }
  }));
  activeTurn.threadId = created.thread.id;
  await recordThreadIdentity?.({ threadId: activeTurn.threadId });
  assertActive();
  let wake = null;
  const completions = new Map();
  const unsubscribe = client.subscribeNotifications({}, event => {
    if (event.method === 'turn/completed' && event.params?.threadId === activeTurn.threadId) {
      completions.set(event.params.turn.id, event.params.turn);
    }
    wake?.();
  });
  try {
    await recordDispatchIntent?.({ threadId: activeTurn.threadId });
    assertActive();
    activeTurn.dispatchAttempted = true;
    let started;
    try {
      started = await (activeTurn.pendingRequest = client.startTurn({ threadId: activeTurn.threadId,
        input: [{ type: 'text', text: canonicalPrompt(prompt, taskData) },
          ...localImagePaths.map(path => ({ type: 'localImage', path }))], outputSchema: outputContract.schema,
        ...(runtime?.reasoningEffort ? { effort: runtime.reasoningEffort } : {}) }));
    } catch (error) {
      if (error.outcomeUnknown === false) {
        activeTurn.dispatchAttempted = false;
        activeTurn.terminal = true;
      }
      throw Object.assign(error, { threadId: activeTurn.threadId });
    }
    activeTurn.turnId = started.turn.id;
    await recordIdentity?.({ threadId: activeTurn.threadId, turnId: activeTurn.turnId });
    assertActive();
    let turn;
    let readFailures = 0;
    let missingAnswerReads = 0;
    while (true) {
      assertActive();
      let awaitingAnswer = false;
      turn = null;
      try {
        const reading = await client.readThread(activeTurn.threadId, { includeTurns: true });
        if (reading.thread.id !== activeTurn.threadId) throw new Error('App Server 返回了不匹配的任务');
        turn = reading.thread.turns.find(value => value.id === activeTurn.turnId);
        const completed = completions.get(activeTurn.turnId);
        awaitingAnswer = completed?.status === 'completed' && reading.thread.status?.type !== 'active'
          && turn?.status === 'completed' && !finalMessage(turn);
        // Notifications can arrive before the durable answer. Do not splice a
        // terminal status into older items and charge a missing-output failure.
        if (completed && turn?.status !== completed.status || unsettledProjection(reading, turn)) turn = null;
        readFailures = 0;
        if (!awaitingAnswer) {
          missingAnswerReads = 0;
          activeTurn.receiptPending = false;
          activeTurn.terminal = false;
        }
      } catch (error) {
        const awaitingInitialFlush = isUnflushedAppServerSession(error) && !completions.has(activeTurn.turnId);
        if (!awaitingInitialFlush && (readFailures++ >= 5 || error.code === 'APP_SERVER_CONNECTION_CLOSED')) {
          throw Object.assign(error, { outcomeUnknown: true });
        }
      }
      if (awaitingAnswer) {
        // The execution ended; only its receipt is unavailable. Retain the exact
        // identity for recovery instead of interrupting or starting it again.
        activeTurn.terminal = true;
        activeTurn.receiptPending = true;
        if (missingAnswerReads++ >= 5) throw Object.assign(new Error('任务已完成，但原答卷尚不可读取，请恢复原请求'), {
          code: 'CODEX_AGENT_RECEIPT_UNAVAILABLE', outcomeUnknown: true,
          threadId: activeTurn.threadId, turnId: activeTurn.turnId
        });
      }
      if (terminal(turn)) break;
      await new Promise(resolve => {
        const timer = setTimeout(done, 1000);
        function done() { clearTimeout(timer); wake = null; activeTurn.controller.signal.removeEventListener('abort', done); resolve(); }
        wake = done;
        activeTurn.controller.signal.addEventListener('abort', done, { once: true });
        if (activeTurn.controller.signal.aborted) done();
      });
    }
    activeTurn.terminal = true;
    activeTurn.receiptPending = false;
    const identity = { threadId: activeTurn.threadId, turnId: activeTurn.turnId };
    return decodeStructuredTurn(turn, identity, outputSchema);
  } catch (error) {
    if (activeTurn.receiptPending) Object.assign(error, { outcomeUnknown: true,
      threadId: activeTurn.threadId, turnId: activeTurn.turnId });
    throw error;
  } finally { unsubscribe(); wake?.(); }
}
