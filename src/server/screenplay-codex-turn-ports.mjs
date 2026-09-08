import { bindAgentOutput } from './agent-output-contract.mjs';
import {
  createStartedTurnIdentityResolver
} from './screenplay-pipeline/started-turn-identity.mjs';
import { turnFailureDetails, assertStrictOutputSchema, createLimiter, canonicalPrompt, toolCallFrom, parseOutput, readExactTerminal, resolveOnlyTurn } from './screenplay-pipeline/codex-turn-contracts.mjs';
import { createHash } from 'node:crypto';
import { isAbsolute, resolve } from 'node:path';

import { codexThreadRuntimeOptions } from './codex-runtime-config.mjs';
import { loadDefaultCodex } from './codex-agent/worker-runtime.mjs';
import { worldModelCapabilityFingerprint } from './screenplay-pipeline/world-overview-contracts.mjs';

const CONTEXT_WINDOW_TOKENS = 1_000_000;
const OUTPUT_RESERVATION_TOKENS = 24_000;
const TOKENIZER_FINGERPRINT = createHash('sha256')
  .update('codex-cli-conservative-utf8-byte-upper-bound-v1', 'utf8')
  .digest('hex');

const jsonClone = (value) => structuredClone(value);
const wait = (milliseconds) => new Promise((resolveWaiting) => setTimeout(resolveWaiting, milliseconds));

export const createScreenplayCodexTurnPorts = ({
  createCodex = loadDefaultCodex,
  readRuntimeConfig = async () => ({ model: null, reasoningEffort: null }),
  resolveTurnId = null,
  workingDirectory,
  maximumConcurrentTurns = 12,
  turnTimeoutMs = null,
  withAppServerClient = null
} = {}) => {
  if (typeof createCodex !== 'function' || typeof readRuntimeConfig !== 'function'
    || (resolveTurnId !== null && typeof resolveTurnId !== 'function')
    || typeof workingDirectory !== 'string'
    || !isAbsolute(workingDirectory) || !Number.isInteger(maximumConcurrentTurns)
    || maximumConcurrentTurns < 1 || maximumConcurrentTurns > 12
    || !(turnTimeoutMs === null || (Number.isSafeInteger(turnTimeoutMs)
      && turnTimeoutMs >= 1_000 && turnTimeoutMs <= 30 * 60_000))
    || (withAppServerClient !== null && typeof withAppServerClient !== 'function')) {
    throw new TypeError('screenplay Codex turn port dependencies are invalid');
  }
  const runAgentLimited = createLimiter(maximumConcurrentTurns);
  const cwd = resolve(workingDirectory);
  const activeTurnsByProject = new Map();

  const { resolveStartedTurnId } = createStartedTurnIdentityResolver({
    resolveTurnId, withAppServerClient
  });
  const registerActiveTurn = (projectId, activeTurn) => {
    if (typeof projectId !== 'string' || !projectId) return;
    const active = activeTurnsByProject.get(projectId) ?? new Set();
    active.add(activeTurn);
    activeTurnsByProject.set(projectId, active);
  };
  const unregisterActiveTurn = (projectId, activeTurn) => {
    const active = activeTurnsByProject.get(projectId);
    if (!active) return;
    active.delete(activeTurn);
    if (active.size === 0) activeTurnsByProject.delete(projectId);
  };
  const requestExactInterrupt = async (
    client,
    { threadId, turnId },
    previous = null,
    { requireTerminalProof = false } = {}
  ) => {
    if (previous?.status === 'terminal_reconciled') return Object.freeze({ ...previous });
    if (['interrupt_requested', 'outcome_unknown'].includes(previous?.status)
      && typeof client.readThread === 'function') {
      try {
        const terminal = await readExactTerminal(client, threadId, turnId);
        if (terminal !== null) return terminal;
      } catch {
        return Object.freeze({ status: 'outcome_unknown', threadId, turnId });
      }
    }
    try {
      await client.interruptTurn(threadId, turnId);
      if (requireTerminalProof && typeof client.readThread === 'function') {
        for (let attempt = 0; attempt < 40; attempt += 1) {
          const terminal = await readExactTerminal(client, threadId, turnId);
          if (terminal !== null) return terminal;
          await wait(25);
        }
        return Object.freeze({ status: 'outcome_unknown', threadId, turnId });
      }
      return Object.freeze({ status: 'interrupt_requested', threadId, turnId });
    } catch {
      try {
        const terminal = typeof client.readThread === 'function'
          ? await readExactTerminal(client, threadId, turnId)
          : null;
        if (terminal !== null) return terminal;
      } catch {
        // The exact identity is retained below so a replay can reconcile it.
      }
      return Object.freeze({ status: 'outcome_unknown', threadId, turnId });
    }
  };
  const annotateUnsettledError = (activeTurn, originalError, interruption) => {
    if (!originalError || typeof originalError !== 'object') return;
    if (typeof activeTurn.threadId === 'string' && activeTurn.threadId) {
      originalError.threadId = activeTurn.threadId;
    }
    if (typeof activeTurn.turnId === 'string' && activeTurn.turnId) {
      originalError.turnId = activeTurn.turnId;
    }
    if (activeTurn.dispatchAttempted) {
      originalError.outcomeUnknown = interruption?.status !== 'terminal_reconciled';
    }
  };
  const interruptUnsettledTurn = async (activeTurn, originalError) => {
    if (activeTurn.terminal) return null;
    activeTurn.cleanupPromise ??= (async () => {
      if (!activeTurn.controller.signal.aborted) activeTurn.controller.abort(originalError);
      if (activeTurn.remoteInterruptRequested) {
        return typeof activeTurn.threadId === 'string'
          && typeof activeTurn.turnId === 'string'
          ? Object.freeze({
              status: 'interrupt_requested',
              threadId: activeTurn.threadId,
              turnId: activeTurn.turnId
            })
          : null;
      }
      if (withAppServerClient === null || typeof activeTurn.threadId !== 'string') return null;
      return withAppServerClient(async (client) => {
        const turnId = await resolveOnlyTurn(client, activeTurn);
        if (turnId === null) return null;
        activeTurn.remoteInterruptRequested = true;
        return requestExactInterrupt(client, {
          threadId: activeTurn.threadId,
          turnId
        }, null, {
          requireTerminalProof: originalError?.code === 'SCREENPLAY_AGENT_TURN_TIMEOUT'
        });
      }).catch(() => null);
    })();
    const interruption = await activeTurn.cleanupPromise;
    annotateUnsettledError(activeTurn, originalError, interruption);
    return interruption;
  };

  const closeTurnEventIterator = async (iterator) => {
    if (typeof iterator?.return !== 'function') return;
    let closing;
    try {
      closing = Promise.resolve(iterator.return());
    } catch {
      return;
    }
    let timeout = null;
    try {
      await Promise.race([
        closing.catch(() => undefined),
        new Promise((resolveWaiting) => {
          timeout = setTimeout(resolveWaiting, 100);
        })
      ]);
    } finally {
      if (timeout !== null) clearTimeout(timeout);
    }
  };

  const runStructuredTurn = ({
    prompt, taskData, outputSchema, model = null, projectId = null, recordIdentity = null
  }) => {
    assertStrictOutputSchema(outputSchema);
    const outputContract = bindAgentOutput(outputSchema, {
      constantFields: ['episodeIndex', 'category', 'sourceFingerprint'],
      nestedConstantFields: ['inputFingerprint', 'rulesFingerprint']
    });
    const activeTurn = {
      controller: new AbortController(),
      threadId: null,
      turnId: null,
      terminal: false,
      dispatchAttempted: false,
      remoteInterruptRequested: false,
      cleanupPromise: null
    };
    registerActiveTurn(projectId, activeTurn);
    const assertNotCancelled = () => {
      if (!activeTurn.controller.signal.aborted) return;
      const reason = activeTurn.controller.signal.reason;
      if (reason instanceof Error) throw reason;
      const error = new Error('SCREENPLAY_RUN_CANCELLED');
      error.code = 'SCREENPLAY_RUN_CANCELLED';
      throw error;
    };
    const awaitTurnStep = (value) => {
      assertNotCancelled();
      return new Promise((resolveStep, rejectStep) => {
        const abort = () => {
          activeTurn.controller.signal.removeEventListener('abort', abort);
          const reason = activeTurn.controller.signal.reason;
          rejectStep(reason instanceof Error ? reason : new Error('SCREENPLAY_RUN_CANCELLED'));
        };
        activeTurn.controller.signal.addEventListener('abort', abort, { once: true });
        if (activeTurn.controller.signal.aborted) {
          abort();
          return;
        }
        Promise.resolve(value).then(
          (result) => {
            activeTurn.controller.signal.removeEventListener('abort', abort);
            resolveStep(result);
          },
          (error) => {
            activeTurn.controller.signal.removeEventListener('abort', abort);
            rejectStep(error);
          }
        );
      });
    };
    const timeout = turnTimeoutMs === null ? null : setTimeout(() => {
      const timeoutError = new Error(
        `剧本 Agent 单次任务超过 ${Math.round(turnTimeoutMs / 1_000)} 秒仍未完成，已安全取消`
      );
      timeoutError.code = 'SCREENPLAY_AGENT_TURN_TIMEOUT';
      activeTurn.controller.abort(timeoutError);
    }, turnTimeoutMs);
    const operation = (async () => {
    assertNotCancelled();
    const runtimeConfig = await awaitTurnStep(readRuntimeConfig());
    assertNotCancelled();
    const codex = await awaitTurnStep(createCodex());
    assertNotCancelled();
    if (!codex || typeof codex.startThread !== 'function') {
      throw new Error('Codex SDK 运行时不可用');
    }
    assertNotCancelled();
    const thread = codex.startThread({
      workingDirectory: cwd,
      skipGitRepoCheck: true,
      sandboxMode: 'read-only',
      networkAccessEnabled: false,
      webSearchMode: 'disabled',
      approvalPolicy: 'never',
      ...codexThreadRuntimeOptions({
        model: model ?? runtimeConfig?.model ?? null,
        reasoningEffort: runtimeConfig?.reasoningEffort ?? null,
        analysisConcurrency: runtimeConfig?.analysisConcurrency ?? 3
      })
    });
    assertNotCancelled();
    activeTurn.dispatchAttempted = true;
    const streamed = await awaitTurnStep(thread.runStreamed(canonicalPrompt(prompt, taskData), {
      outputSchema: jsonClone(outputContract.schema),
      signal: activeTurn.controller.signal
    }));
    if (!streamed?.events || typeof streamed.events[Symbol.asyncIterator] !== 'function') {
      throw new Error('Codex SDK 未返回事件流');
    }
    let threadId = null;
    let turnId = null;
    let finalMessage = '';
    let completed = false;
    const toolCalls = [];
    const eventIterator = streamed.events[Symbol.asyncIterator]();
    try {
      while (true) {
        const step = await awaitTurnStep(eventIterator.next());
        if (step.done) break;
        const event = step.value;
        if (event?.type === 'thread.started') {
          threadId = event.thread_id;
          activeTurn.threadId = threadId;
          turnId = await awaitTurnStep(resolveStartedTurnId({ threadId, projectId }));
          activeTurn.turnId = turnId;
          assertNotCancelled();
          if (typeof recordIdentity === 'function') {
            await awaitTurnStep(recordIdentity({ threadId, turnId }));
          }
        } else if (event?.type === 'item.completed' && event.item?.type === 'agent_message') {
          finalMessage = event.item.text;
        } else if (event?.type === 'item.completed' && [
          'command_execution', 'file_change', 'mcp_tool_call', 'web_search'
        ].includes(event.item?.type)) {
          toolCalls.push(toolCallFrom(event.item));
        } else if (event?.type === 'turn.failed') {
          activeTurn.terminal = true;
          const failure = turnFailureDetails(event.error);
          const error = new Error(failure.message);
          if (failure.code !== null) error.code = failure.code;
          if (Number.isInteger(failure.status)) error.status = failure.status;
          error.outcomeUnknown = false;
          if (threadId) Object.assign(error, { threadId, turnId });
          throw error;
        } else if (event?.type === 'turn.completed') {
          completed = true;
          activeTurn.terminal = true;
        }
      }
    } catch (error) {
      await interruptUnsettledTurn(activeTurn, error);
      await closeTurnEventIterator(eventIterator);
      throw error;
    }
    if (!threadId || !completed) {
      const error = new Error('Codex turn 没有可证明的完成状态');
      error.outcomeUnknown = true;
      if (threadId) Object.assign(error, { threadId, turnId });
      throw error;
    }
    let output;
    try {
      output = outputContract.restore(parseOutput(finalMessage));
    } catch (error) {
      error.outcomeUnknown = false;
      Object.assign(error, {
        threadId,
        turnId,
        turnStatus: 'completed_invalid'
      });
      throw error;
    }
    return Object.freeze({
      threadId,
      turnId,
      output,
      toolCalls: Object.freeze(toolCalls)
    });
    })();
    return operation.catch(async (error) => {
      await interruptUnsettledTurn(activeTurn, error);
      throw error;
    }).finally(() => {
      if (timeout !== null) clearTimeout(timeout);
      unregisterActiveTurn(projectId, activeTurn);
    });
  };

  const runCategoryChildTurn = (invocation) => runStructuredTurn({
    prompt: invocation.prompt,
    taskData: {
      episodeIndex: invocation.episodeIndex,
      category: invocation.category,
      sourceFingerprint: invocation.sourceFingerprint,
      episode: jsonClone(invocation.episode)
    },
    outputSchema: invocation.outputSchema,
    projectId: invocation.projectId ?? null,
    recordIdentity: invocation.recordAttemptIdentity
  });

  const runEpisodeSession = (invocation) => runAgentLimited(() => {
    if (!invocation || typeof invocation.runCategoryTurns !== 'function') {
      throw new TypeError('episode session must provide runCategoryTurns');
    }
    return invocation.runCategoryTurns((childInvocation) => runCategoryChildTurn({
      ...childInvocation,
      projectId: invocation.projectId
    }));
  });

  // Kept as a compatibility boundary for focused tests and injected adapters. Production
  // episode extraction enters through runEpisodeSession; asset and narrative children share one slot.
  const runCategoryTurn = (invocation) => runAgentLimited(() => runCategoryChildTurn(invocation));

  const runMergeTurn = (invocation, control = {}) => runAgentLimited(async () => {
    await control.assertCanStart?.();
    const { prompt, outputSchema, ...taskData } = invocation;
    const result = await runStructuredTurn({
      prompt,
      taskData: jsonClone(taskData),
      outputSchema,
      projectId: control.projectId ?? null,
      recordIdentity: control.recordInvocationIdentity ?? null
    });
    if (result.toolCalls.length > 0) {
      const error = new Error('逐块归并 Agent 不得调用工具');
      error.code = 'MERGE_AGENT_TOOL_CALL_REJECTED';
      throw error;
    }
    return result.output;
  });

  const runWorldTurn = (invocation) => runAgentLimited(async () => {
    const result = await runStructuredTurn({
      prompt: invocation.prompt,
      taskData: jsonClone(invocation.taskData),
      outputSchema: invocation.outputSchema,
      model: invocation.model,
      projectId: invocation.projectId ?? null,
      recordIdentity: (identity) => invocation.recordInvocationIdentity({
        ...identity,
        threadMode: 'new_thread'
      })
    });
    return Object.freeze({ status: 'completed', ...result, threadMode: 'new_thread' });
  });

  const runProductionNoteTurn = (invocation) => runAgentLimited(() => runStructuredTurn({
    prompt: invocation.prompt,
    taskData: jsonClone(invocation.input),
    outputSchema: invocation.outputSchema,
    projectId: invocation.projectId ?? null,
    recordIdentity: invocation.recordInvocationIdentity ?? null
  }));

  const reconcileProductionNoteTurn = async ({ threadId, turnId } = {}) => {
    if (typeof threadId !== 'string' || !threadId
      || typeof turnId !== 'string' || !turnId) {
      throw new TypeError('production-note exact turn identity is required');
    }
    if (withAppServerClient !== null) {
      try {
        const terminal = await withAppServerClient(
          (client) => readExactTerminal(client, threadId, turnId)
        );
        if (terminal !== null) return terminal;
      } catch {
        // The durable exact identity remains blocked when the App Server cannot prove a terminal.
      }
    }
    return Object.freeze({ status: 'outcome_unknown', threadId, turnId });
  };

  const interruptProjectTurns = async ({
    projectId, retiredCalls = [], previousInterruptions = []
  } = {}) => {
    const active = [...(activeTurnsByProject.get(projectId) ?? [])];
    for (const turn of active) {
      const error = new Error('SCREENPLAY_RUN_CANCELLED');
      error.code = 'SCREENPLAY_RUN_CANCELLED';
      // Reserve cancellation cleanup before abort wakes the SDK stream. The caller below
      // owns resolving any not-yet-persisted turn identity and issuing the remote request.
      turn.remoteInterruptRequested = true;
      turn.controller.abort(error);
    }
    if (withAppServerClient !== null) {
      await withAppServerClient(async (client) => Promise.all(active.map(async (turn) => {
        if (turn.threadId === null || turn.turnId !== null) return;
        await resolveOnlyTurn(client, turn);
      }))).catch(() => undefined);
    }
    const beforeIdentity = active.filter(({ threadId, turnId }) => (
      threadId === null || turnId === null
    )).map(() => Object.freeze({
      status: 'interrupt_requested_before_identity', threadId: null, turnId: null
    }));
    const retiredIdentities = retiredCalls.flatMap((call) => (
      Array.isArray(call?.turns) ? call.turns : []
    ));
    const previousIdentities = previousInterruptions.filter(({ threadId, turnId }) => (
      typeof threadId === 'string' && threadId && typeof turnId === 'string' && turnId
    ));
    const exactIdentities = [...new Map([
      ...active,
      ...retiredIdentities,
      ...previousIdentities
    ].filter(({ threadId, turnId }) => (
      typeof threadId === 'string' && threadId && typeof turnId === 'string' && turnId
    )).map((identity) => [`${identity.threadId}\0${identity.turnId}`, identity])).values()];
    if (exactIdentities.length === 0) return Object.freeze(beforeIdentity);
    const exactKeys = new Set(exactIdentities.map(({ threadId, turnId }) => `${threadId}\0${turnId}`));
    for (const turn of active) {
      if (exactKeys.has(`${turn.threadId}\0${turn.turnId}`)) {
        turn.remoteInterruptRequested = true;
      }
    }
    if (withAppServerClient === null) {
      const activeKeys = new Set(active.filter(({ threadId, turnId }) => (
        typeof threadId === 'string' && threadId && typeof turnId === 'string' && turnId
      )).map(({ threadId, turnId }) => `${threadId}\0${turnId}`));
      return Object.freeze([...beforeIdentity, ...exactIdentities.map(({ threadId, turnId }) => (
        Object.freeze({
          status: activeKeys.has(`${threadId}\0${turnId}`)
            ? 'interrupt_requested' : 'outcome_unknown',
          threadId,
          turnId
        })
      ))]);
    }
    let remoteResults;
    try {
      remoteResults = await withAppServerClient(async (client) => Promise.all(
        exactIdentities.map(async ({ threadId, turnId }) => {
          const previous = previousInterruptions.find((result) => (
            result?.threadId === threadId && result?.turnId === turnId
          ));
          return requestExactInterrupt(client, { threadId, turnId }, previous);
        })
      ));
    } catch {
      remoteResults = exactIdentities.map(({ threadId, turnId }) => Object.freeze({
        status: 'outcome_unknown', threadId, turnId
      }));
    }
    return Object.freeze([...beforeIdentity, ...remoteResults]);
  };

  const resolveWorldModelCapability = async ({ model }) => {
    const capability = {
      model,
      contractRevision: 'codex-sdk-model-capability-v1',
      tokenizerFingerprint: TOKENIZER_FINGERPRINT,
      contextWindowTokens: CONTEXT_WINDOW_TOKENS,
      outputReservationTokens: OUTPUT_RESERVATION_TOKENS
    };
    return Object.freeze({
      ...capability,
      capabilityFingerprint: worldModelCapabilityFingerprint(capability)
    });
  };

  const measureWorldInvocation = async ({ model, capabilityFingerprint, prompt, taskData, outputSchema }) => ({
    model,
    capabilityFingerprint,
    certainty: 'upper_bound',
    inputTokensUpperBound: Math.max(1, Buffer.byteLength(JSON.stringify({
      prompt, taskData, outputSchema
    }), 'utf8'))
  });

  return Object.freeze({
    runEpisodeSession,
    runCategoryTurn,
    runMergeTurn,
    runWorldTurn,
    runProductionNoteTurn,
    reconcileProductionNoteTurn,
    interruptProjectTurns,
    resolveWorldModelCapability,
    measureWorldInvocation
  });
};
