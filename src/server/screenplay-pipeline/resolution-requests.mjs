import { jsonSha256 } from './episode-candidate-schema.mjs';
import { createMatchingFailureGate } from './matching-retries.mjs';
import { matchingOutputReferences, restoreMatchingReferences } from './matching-input.mjs';

const unknown = pending => Object.assign(new Error('消解原请求尚未取回完整回执，禁止替代派发'), {
  code: 'MATCHING_REQUEST_OUTCOME_UNKNOWN', outcomeUnknown: true,
  threadId: pending?.threadId ?? null, turnId: pending?.turnId ?? null
});
const exhausted = state => Object.assign(new Error(state.lastError?.message ?? '消解失败重试已耗尽，请继续重试或取消'), {
  code: 'MERGE_PACKET_RETRIES_EXHAUSTED', retriesExhausted: true, outcomeUnknown: false,
  failureCode: state.lastError?.code
});
const familyStateKey = key => `${key}-retry`;
const initialState = () => ({ protocolVersion: 1, failures: 0, failureLimit: 6, retryRequests: [], chargedRequests: [] });
const readFamily = async (key, readCheckpoint) => {
  const state = await readCheckpoint(familyStateKey(key)) ?? initialState();
  if (state.protocolVersion !== 1 || !Number.isSafeInteger(state.failures) || state.failures < 0
    || !Number.isSafeInteger(state.failureLimit) || state.failureLimit < 6 || state.failures > state.failureLimit
    || !Array.isArray(state.retryRequests) || !Array.isArray(state.chargedRequests)
    || state.activeRequestKey != null && !/^[a-f0-9]{64}-request$/u.test(state.activeRequestKey)) {
    throw Object.assign(new Error('消解任务族预算记录无效'), { code: 'MATCHING_RETRY_STATE_INVALID' });
  }
  return state;
};
const errorData = error => ({ code: String(error?.code ?? 'MERGE_AGENT_FAILURE'),
  message: String(error?.message ?? '消解失败').slice(0, 512) });

// The complete physical receipt is durable before independent answers are used.
// Charging is idempotent across a crash between any two per-family writes.
export async function settleResolutionRequest({ requestKey, record, readCheckpoint, writeCheckpoint, validateResult }) {
  if (record.pending) throw unknown(record.pending);
  const valid = [], invalid = [];
  for (const task of record.tasks) {
    const cached = await readCheckpoint(task.resultKey);
    if (cached) { valid.push({ task, result: cached }); continue; }
    try {
      if (record.failure) throw record.failure;
      const responses = restoreMatchingReferences(record.output, record.outputReferences)?.results;
      if (!Array.isArray(responses)) throw new Error('消解答卷缺少任务结果数组');
      const matches = responses.filter(result => result?.taskId === task.taskId);
      if (matches.length !== 1) throw new Error('消解答卷缺少任务或重复提交同一任务');
      valid.push({ task, result: validateResult(matches[0], task.validation) });
    } catch (error) { invalid.push({ task, error: errorData(error) }); }
  }
  for (const { task, result } of valid) await writeCheckpoint(task.resultKey, result);
  const charges = new Map(invalid.flatMap(({ task, error }) => task.familyKeys.map(key => [key, error])));
  for (const [key, lastError] of charges) {
    const state = await readFamily(key, readCheckpoint);
    if (state.chargedRequests.includes(requestKey)) continue;
    if (state.failures >= state.failureLimit) throw exhausted(state);
    await writeCheckpoint(familyStateKey(key), { ...state, failures: state.failures + 1, lastError,
      chargedRequests: [...state.chargedRequests, requestKey] });
  }
  await writeCheckpoint(requestKey, { ...record, settled: true });
  for (const key of new Set(record.tasks.flatMap(task => task.familyKeys))) {
    const state = await readFamily(key, readCheckpoint);
    if (state.activeRequestKey === requestKey) await writeCheckpoint(familyStateKey(key), { ...state, activeRequestKey: null });
  }
  return { valid, invalid };
}

// A cached answer may be used only after every admitted receipt in its family
// is known. This also protects the matching driver's completed-stage shortcut.
export async function reconcileResolutionFamilies({ familyKeys, readCheckpoint, writeCheckpoint, validateResult }) {
  for (const key of new Set(familyKeys)) {
    let state = await readFamily(key, readCheckpoint);
    if (!state.activeRequestKey) continue;
    const requestKey = state.activeRequestKey;
    const active = await readCheckpoint(requestKey);
    if (active?.pending) throw unknown(active.pending);
    if (active && !active.settled) await settleResolutionRequest({ requestKey,
      record: active, readCheckpoint, writeCheckpoint, validateResult });
    state = await readFamily(key, readCheckpoint);
    if (state.activeRequestKey === requestKey) await writeCheckpoint(familyStateKey(key), { ...state, activeRequestKey: null });
  }
}

export async function runResolutionRequests({ packets, makeInvocation, runTurn, validateResult,
  readCheckpoint, writeCheckpoint, control = {}, maximumConcurrentTasks = 12, onRequest = () => {} }) {
  if (!Number.isSafeInteger(maximumConcurrentTasks) || maximumConcurrentTasks < 1 || maximumConcurrentTasks > 12) {
    throw new TypeError('消解并发设置必须在 1–12 之间');
  }
  const gate = createMatchingFailureGate();
  const order = [];
  for (const packet of packets) {
    const taskKey = jsonSha256(packet.map(task => task.resultKey));
    const states = await Promise.all(packet.flatMap(task => task.familyKeys).map(key => readFamily(key, readCheckpoint)));
    const failed = states.some(state => state.failures > 0);
    const unfinished = (await Promise.all(packet.map(task => readCheckpoint(task.resultKey)))).some(result => !result);
    if (failed && unfinished) gate.failed(taskKey);
    order.push({ packet, taskKey, failed: failed && unfinished });
  }
  order.sort((a, b) => Number(b.failed) - Number(a.failed));
  const familyLocks = new Map();
  const lockFamilies = async packet => {
    const keys = [...new Set(packet.flatMap(task => task.familyKeys))];
    const previous = keys.map(key => familyLocks.get(key)).filter(Boolean);
    let release;
    const locked = new Promise(resolve => { release = resolve; });
    // Reserve all keys before yielding: overlapping packets serialize, while
    // unrelated families retain the configured physical request concurrency.
    for (const key of keys) familyLocks.set(key, locked);
    await Promise.all(previous);
    return () => { release(); for (const key of keys) if (familyLocks.get(key) === locked) familyLocks.delete(key); };
  };
  let cursor = 0;
  const worker = async () => {
    while (cursor < order.length) {
      const { packet, taskKey } = order[cursor++];
      const unlock = await lockFamilies(packet);
      try {
        let remaining = packet;
        while (remaining.length) {
          await reconcileResolutionFamilies({ familyKeys: packet.flatMap(task => task.familyKeys),
            readCheckpoint, writeCheckpoint, validateResult });
          const cached = await Promise.all(remaining.map(task => readCheckpoint(task.resultKey)));
          remaining = remaining.filter((_, index) => !cached[index]);
          if (!remaining.length) break;
          await gate.enter(taskKey);
          await control.assertCanStart?.();
          const budgets = {}, previousErrors = new Map();
          for (const key of new Set(remaining.flatMap(task => task.familyKeys))) {
            const state = await readFamily(key, readCheckpoint);
            if (state.failures >= state.failureLimit) throw exhausted(state);
            budgets[key] = state.failures;
            if (state.lastError) previousErrors.set(key, state.lastError);
            await writeCheckpoint(familyStateKey(key), state);
          }
          const settledAnswers = await Promise.all(remaining.map(task => readCheckpoint(task.resultKey)));
          remaining = remaining.filter((_, index) => !settledAnswers[index]);
          if (!remaining.length) break;
          const requestKey = `${jsonSha256({ protocol: 2, results: remaining.map(task => task.resultKey), budgets })}-request`;
          let record = await readCheckpoint(requestKey);
          if (record?.pending) throw unknown(record.pending);
          if (!record) {
            const invocation = makeInvocation(remaining);
            const retryFeedback = remaining.flatMap(task => {
              const errors = [...new Map(task.familyKeys.filter(key => previousErrors.has(key))
                .map(key => [JSON.stringify(previousErrors.get(key)), previousErrors.get(key)])).values()];
              return errors.length ? [{ taskId: task.taskId, errors }] : [];
            });
            if (retryFeedback.length) invocation.retryFeedback = retryFeedback;
            record = { protocolVersion: 2, tasks: remaining.map(({ input, ...task }) => task),
              outputReferences: matchingOutputReferences(invocation),
              binding: { operationId: control.operationId ?? null, inputFingerprint: invocation.inputFingerprint ?? null,
                runFence: control.runFence ?? null },
              outputSchema: invocation.outputSchema ?? null, settled: false,
              pending: { phase: 'preparing', threadId: null, turnId: null } };
            await writeCheckpoint(requestKey, record);
            for (const key of new Set(remaining.flatMap(task => task.familyKeys))) {
              const state = await readFamily(key, readCheckpoint);
              await writeCheckpoint(familyStateKey(key), { ...state, activeRequestKey: requestKey });
            }
            const persistIdentity = async pending => {
              record = { ...record, pending };
              await writeCheckpoint(requestKey, record);
            };
            let output, failure;
            try {
              await onRequest(invocation, remaining, { requestKey });
              output = await runTurn(invocation, { ...control,
                assertCanStart: async () => { await gate.enter(taskKey, { isolatePeerFailure: true }); await control.assertCanStart?.(); },
                recordThreadIdentity: identity => persistIdentity({ ...identity, phase: 'thread_created', turnId: null }),
                recordDispatchIntent: identity => persistIdentity({ ...identity, phase: 'dispatching', turnId: null }),
                recordInvocationIdentity: async identity => {
                  await persistIdentity({ ...identity, phase: 'running' });
                  await control.recordInvocationIdentity?.(identity);
                }
              });
            } catch (error) {
              if (error.code === 'MATCHING_PEER_BLOCKED') {
                if (['preparing', 'thread_created'].includes(record.pending.phase)) await writeCheckpoint(requestKey, null);
                else throw unknown(record.pending);
                throw error;
              }
              if (error.outcomeUnknown || ['SCREENPLAY_RUN_PAUSED', 'SCREENPLAY_RUN_CANCELLED', 'SCREENPLAY_RUN_FENCED'].includes(error.code)) {
                // Pre-dispatch cancellation is safe to replay; an admitted request keeps its identity.
                if (error.outcomeUnknown === false || !error.outcomeUnknown && ['preparing', 'thread_created'].includes(record.pending.phase)) {
                  await writeCheckpoint(requestKey, null);
                }
                throw error;
              }
              gate.failed(taskKey);
              failure = errorData(error);
            }
            record = { ...record, identity: record.pending, pending: null, ...(failure ? { failure } : { output }) };
            try { await writeCheckpoint(requestKey, record); }
            catch (error) { throw Object.assign(error, { outcomeUnknown: true,
              threadId: record.identity.threadId, turnId: record.identity.turnId }); }
          }
          let settlement;
          try { settlement = await settleResolutionRequest({ requestKey, record, readCheckpoint, writeCheckpoint, validateResult }); }
          catch (error) {
            if (!error.retriesExhausted) Object.assign(error, { outcomeUnknown: true,
              threadId: record.identity?.threadId ?? null, turnId: record.identity?.turnId ?? null });
            throw error;
          }
          if (settlement.invalid.length) gate.failed(taskKey);
          remaining = settlement.invalid.map(({ task }) => packet.find(item => item.taskId === task.taskId));
        }
        gate.recovered(taskKey);
      } finally { unlock(); }
    }
  };
  const settled = await Promise.allSettled(Array.from({ length: Math.min(maximumConcurrentTasks, order.length) },
    () => worker().catch(error => { gate.stop(error); throw error; })));
  const failure = settled.find(result => result.status === 'rejected' && result.reason?.outcomeUnknown)
    ?? settled.find(result => result.status === 'rejected' && result.reason?.code !== 'MATCHING_PEER_BLOCKED')
    ?? settled.find(result => result.status === 'rejected');
  if (failure) throw failure.reason;
  return Promise.all(packets.flat().map(task => readCheckpoint(task.resultKey)));
}
