import { jsonSha256 } from './episode-candidate-schema.mjs';
import { createMatchingFailureGate } from './matching-retries.mjs';
import { isInputCapacityFailure, isLocalInputCapacityFailure } from './context-capacity-failure.mjs';

const initial = () => ({ protocolVersion: 1, failures: 0, failureLimit: 6, retryRequests: [], chargedRequests: [] });
const unknown = pending => Object.assign(new Error('重要性原请求终态尚未确认，必须恢复原请求'), {
  code: 'NARRATIVE_OUTCOME_UNKNOWN', outcomeUnknown: true, threadId: pending?.threadId, turnId: pending?.turnId
});
const exhausted = state => Object.assign(new Error(state.lastError?.message ?? '重要性评估重试已耗尽'), {
  code: 'NARRATIVE_RETRIES_EXHAUSTED', retriesExhausted: true, outcomeUnknown: false
});
const errorData = error => ({ code: String(error.code ?? 'NARRATIVE_TURN_FAILED'), message: String(error.message).slice(0, 1000),
  outcomeUnknown: false, capacity: isInputCapacityFailure(error) });

// Budgets belong to forms, so splitting a capacity-rejected batch cannot give
// any form a new retry allowance. Receipts belong to exact physical requests.
export function createNarrativeRequests({ scope, readCheckpoint, writeCheckpoint, runTurn, control = {}, onRequest = async () => {} }) {
  const gate = createMatchingFailureGate();
  const budgetKey = formId => `${jsonSha256({ scope, formId })}-retry`;
  const budget = async formId => {
    const state = await readCheckpoint(budgetKey(formId)) ?? initial();
    if (state.protocolVersion !== 1 || !Number.isSafeInteger(state.failures) || state.failures < 0
      || !Number.isSafeInteger(state.failureLimit) || state.failureLimit < 6 || state.failures > state.failureLimit
      || !Array.isArray(state.chargedRequests) || !Array.isArray(state.retryRequests)) {
      throw Object.assign(new Error('重要性失败预算记录无效'), { code: 'NARRATIVE_STATE_INVALID' });
    }
    return state;
  };
  const failForms = async (forms, key, failure) => {
    for (const form of forms) {
      const state = await budget(form.formId);
      if (state.chargedRequests.includes(key)) continue;
      if (state.failures >= state.failureLimit) throw exhausted(state);
      await writeCheckpoint(budgetKey(form.formId), { ...state, failures: state.failures + 1,
        lastError: failure, chargedRequests: [...state.chargedRequests, key] });
    }
  };
  return {
    gate,
    async hasFailure(forms) { return (await Promise.all(forms.map(form => budget(form.formId)))).some(state => state.failures); },
    async ask({ forms, invocation, validate, key }) {
      try {
        const pointerKey = `${jsonSha256({ scope, invocation })}-active`;
        while (true) {
          await gate.enter(key);
          await control.assertCanStart?.();
          const states = await Promise.all(forms.map(form => budget(form.formId)));
          const priorKey = (await readCheckpoint(pointerKey))?.requestKey;
          const prior = priorKey ? await readCheckpoint(priorKey) : null;
          // A confirmed local size rejection for this exact invocation remains
          // useful after manual retry: replay it into the split planner, not the model.
          const replayPrior = prior && (!prior.settled || !prior.pending && isLocalInputCapacityFailure(prior.failure));
          const requestKey = replayPrior ? priorKey
            : `${jsonSha256({ scope, invocation, budgets: states.map(state => state.failures) })}-request`;
          let record = replayPrior ? prior : await readCheckpoint(requestKey);
          if (record?.pending) throw unknown(record.pending);
          if (!record) {
            const blocked = states.find(state => state.failures >= state.failureLimit);
            if (blocked) throw exhausted(blocked);
            record = { protocolVersion: 1, phase: 'importance', binding: { operationId: control.operationId ?? null,
              inputFingerprint: control.inputFingerprint ?? null, runFence: control.runFence ?? null },
              outputSchema: invocation.outputSchema, formIds: forms.map(form => form.formId),
              preparedAt: new Date().toISOString(), inputBytes: Buffer.byteLength(JSON.stringify(invocation)),
              pending: { phase: 'preparing', threadId: null, turnId: null } };
            await writeCheckpoint(requestKey, record);
            await writeCheckpoint(pointerKey, { requestKey });
            const persist = async pending => { record = { ...record, pending }; await writeCheckpoint(requestKey, record); };
            let output, failure;
            try {
              const retryFeedback = [...new Map(states.filter(state => state.lastError && !isLocalInputCapacityFailure(state.lastError))
                .map(state => [JSON.stringify(state.lastError), state.lastError])).values()];
              await onRequest(invocation, { requestKey });
              output = await runTurn({ ...invocation, ...(retryFeedback.length ? { retryFeedback } : {}) }, { ...control,
                assertCanStart: async () => { await gate.enter(key, { isolatePeerFailure: true }); await control.assertCanStart?.(); },
                recordThreadIdentity: value => persist({ ...value, phase: 'thread_created', turnId: null }),
                recordDispatchIntent: value => persist({ ...value, phase: 'dispatching', turnId: null }),
                recordInvocationIdentity: async value => { await persist({ ...value, phase: 'running' }); await control.recordInvocationIdentity?.(value); }
              });
            } catch (error) {
              if (error.code === 'MATCHING_PEER_BLOCKED') {
                if (['preparing', 'thread_created'].includes(record.pending.phase)) await writeCheckpoint(requestKey, null);
                else throw unknown(record.pending);
                throw error;
              }
              if (error.outcomeUnknown || ['SCREENPLAY_RUN_PAUSED', 'SCREENPLAY_RUN_CANCELLED', 'SCREENPLAY_RUN_FENCED', 'SCREENPLAY_RUN_FENCE_RETIRED'].includes(error.code)) {
                if (error.outcomeUnknown === false || !error.outcomeUnknown && ['preparing', 'thread_created'].includes(record.pending.phase)) await writeCheckpoint(requestKey, null);
                throw error;
              }
              gate.failed(key); failure = errorData(error);
            }
            record = { ...record, identity: record.pending, pending: null, receivedAt: new Date().toISOString(), ...(failure ? { failure } : { output }) };
            try { await writeCheckpoint(requestKey, record); }
            catch (error) { throw Object.assign(error, { outcomeUnknown: true, threadId: record.identity?.threadId, turnId: record.identity?.turnId }); }
          }
          let output, failure = record.failure;
          if (record.identity?.turnId) await control.settleInvocationIdentity?.({ threadId: record.identity.threadId, turnId: record.identity.turnId });
          if (!failure) {
            try { output = validate(record.output); }
            catch (error) { failure = errorData(error); }
          }
          if (!failure) { gate.recovered(key); return output; }
          gate.failed(key);
          if (isLocalInputCapacityFailure(failure)) {
            // No model request was dispatched. Retain the original receipt and
            // any historical charges, but do not spend another model retry.
            if (!record.settled) await writeCheckpoint(requestKey, { ...record, failure, settled: true });
            gate.recovered(key);
            throw Object.assign(new Error(failure.message), { ...failure, capacity: true, capacitySplit: forms.length > 1 });
          }
          await failForms(forms, requestKey, failure);
          await writeCheckpoint(requestKey, { ...record, failure, settled: true });
          if (failure.capacity && forms.length > 1) {
            gate.recovered(key);
            throw Object.assign(new Error(failure.message), { ...failure, capacitySplit: true });
          }
        }
      } catch (error) {
        if (!error.capacitySplit) gate.stop(error);
        throw error;
      }
    }
  };
}
