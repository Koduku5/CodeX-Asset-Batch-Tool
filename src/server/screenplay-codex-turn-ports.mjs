import { runAppServerStructuredTurn, reconcileAppServerStructuredTurn } from './screenplay-pipeline/app-server-structured-turn.mjs';
import { compactMatchingInput, compactCoverageWireInput } from './screenplay-pipeline/matching-input.mjs';
import { runNativeEpisodeSession, interruptNativeEpisodeFamily } from './screenplay-pipeline/native-episode-session.mjs';
import { createLimiter, readExactTerminal, resolveOnlyTurn, isUnflushedAppServerSession } from './screenplay-pipeline/codex-turn-contracts.mjs';
import { createHash } from 'node:crypto';
import { isAbsolute, resolve } from 'node:path';

import { worldModelCapabilityFingerprint } from './screenplay-pipeline/world-overview-contracts.mjs';
import { productionNoteOutputSchema } from './screenplay-pipeline/production-note-service.mjs';

const CONTEXT_WINDOW_TOKENS = 1_000_000;
const OUTPUT_RESERVATION_TOKENS = 24_000;
const TOKENIZER_FINGERPRINT = createHash('sha256')
  .update('codex-cli-conservative-utf8-byte-upper-bound-v1', 'utf8')
  .digest('hex');

const jsonClone = (value) => structuredClone(value);
const wait = (milliseconds) => new Promise((resolveWaiting) => setTimeout(resolveWaiting, milliseconds));

export const createScreenplayCodexTurnPorts = ({
  readRuntimeConfig = async () => ({ model: null, reasoningEffort: null }),
  workingDirectory,
  maximumConcurrentTurns = 12,
  turnTimeoutMs = null,
  withAppServerClient = null
} = {}) => {
  if (typeof readRuntimeConfig !== 'function'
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
    // A completed turn may already be in the durable call ledger. Read it before
    // issuing an interrupt: App Server need not acknowledge an obsolete request.
    if (typeof client.readThread === 'function') {
      try {
        const terminal = await readExactTerminal(client, threadId, turnId);
        if (terminal !== null) return terminal;
      } catch (error) {
        if (!isUnflushedAppServerSession(error)) return Object.freeze({ status: 'outcome_unknown', threadId, turnId });
      }
    }
    try {
      await client.interruptTurn(threadId, turnId);
      if (requireTerminalProof && typeof client.readThread === 'function') {
        for (let attempt = 0; attempt < 40; attempt += 1) {
          try {
            const terminal = await readExactTerminal(client, threadId, turnId);
            if (terminal !== null) return terminal;
          } catch (error) { if (!isUnflushedAppServerSession(error)) throw error; }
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
    } else if (originalError.outcomeUnknown !== true && !activeTurn.nativeFamily) {
      originalError.outcomeUnknown = false;
    }
  };
  const interruptUnsettledTurn = async (activeTurn, originalError) => {
    if (activeTurn.receiptPending) {
      Object.assign(originalError, { outcomeUnknown: true, threadId: activeTurn.threadId, turnId: activeTurn.turnId });
      return null;
    }
    if (activeTurn.terminal && !activeTurn.nativeFamily) return null;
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
        if (activeTurn.nativeFamily) {
          const family = await interruptNativeEpisodeFamily(client, activeTurn.threadId);
          return { status: family.every(turn => turn.status === 'terminal_reconciled') ? 'terminal_reconciled' : 'outcome_unknown',
            threadId: activeTurn.threadId, turnId: activeTurn.turnId, family };
        }
        const turnId = await resolveOnlyTurn(client, activeTurn);
        if (turnId === null) return null;
        activeTurn.remoteInterruptRequested = true;
        return requestExactInterrupt(client, {
          threadId: activeTurn.threadId,
          turnId
        }, null, {
          requireTerminalProof: true
        });
      }).catch(() => null);
    })();
    const interruption = await activeTurn.cleanupPromise;
    annotateUnsettledError(activeTurn, originalError, interruption);
    return interruption;
  };

  const runStructuredTurn = async ({ prompt, taskData, outputSchema, model = null, projectId = null, recordIdentity = null,
    recordThreadIdentity, recordDispatchIntent, runtimeConfig = null, localImagePaths = [] }) => {
    if (!Array.isArray(localImagePaths) || localImagePaths.some(path => typeof path !== 'string' || !isAbsolute(path))) {
      throw new TypeError('参考图片必须使用绝对文件路径');
    }
    if (withAppServerClient === null) throw new Error('剧本分析需要 App Server');
    const activeTurn = { controller: new AbortController(), threadId: null, turnId: null,
      terminal: false, dispatchAttempted: false, remoteInterruptRequested: false,
      cleanupPromise: null, appServerTurn: true };
    registerActiveTurn(projectId, activeTurn);
    const timeout = turnTimeoutMs === null ? null : setTimeout(() => {
      activeTurn.controller.abort(Object.assign(new Error('剧本任务执行超时，正在核对取消状态'), { code: 'SCREENPLAY_AGENT_TURN_TIMEOUT' }));
    }, turnTimeoutMs);
    try {
      const runtime = runtimeConfig ?? await readRuntimeConfig();
      return await withAppServerClient(client => runAppServerStructuredTurn({ client, activeTurn,
        cwd, runtime, prompt, taskData, outputSchema, model, recordIdentity, recordThreadIdentity, recordDispatchIntent, localImagePaths }));
    } catch (error) {
      await interruptUnsettledTurn(activeTurn, error);
      throw error;
    } finally {
      if (timeout !== null) clearTimeout(timeout);
      unregisterActiveTurn(projectId, activeTurn);
    }
  };

  const runEpisodeSession = (invocation) => runAgentLimited(async () => {
    if (withAppServerClient === null) throw new Error('单集原生 Subagent 分析需要 App Server');
    const activeTurn = { controller: new AbortController(), threadId: null, turnId: null,
      terminal: false, dispatchAttempted: false, remoteInterruptRequested: false, cleanupPromise: null,
      nativeFamily: true };
    registerActiveTurn(invocation.projectId, activeTurn);
    try {
      const runtime = await readRuntimeConfig();
      return await withAppServerClient(client => runNativeEpisodeSession({ client, cwd, runtime, invocation, activeTurn }));
    } catch (error) {
      if (!invocation.receiptRevalidation) await interruptUnsettledTurn(activeTurn, error);
      throw error;
    } finally { unregisterActiveTurn(invocation.projectId, activeTurn); }
  });

  const runMergeTurn = (invocation, control = {}) => runAgentLimited(async () => {
    await control.assertCanStart?.();
    const { prompt, outputSchema, runtimeConfig = null, localImagePaths = [], ...taskData } = invocation;
    const result = await runStructuredTurn({
      prompt,
      taskData: taskData.phase === 'association_coverage' ? compactCoverageWireInput(taskData)
        : taskData.texts && taskData.evidence ? compactMatchingInput(taskData) : jsonClone(taskData),
      outputSchema,
      runtimeConfig,
      localImagePaths,
      projectId: control.projectId ?? null,
      recordIdentity: control.recordInvocationIdentity ?? null,
      recordThreadIdentity: control.recordThreadIdentity,
      recordDispatchIntent: control.recordDispatchIntent
    });
    if (result.toolCalls.length > 0) {
      const error = new Error('逐块归并 Agent 不得调用工具');
      error.code = 'MERGE_AGENT_TOOL_CALL_REJECTED';
      throw error;
    }
    return result.output;
  });

  const reconcileMergeTurn = async invocation => {
    if (withAppServerClient === null) throw Object.assign(new Error('消解恢复需要 App Server'), { outcomeUnknown: true });
    const result = await withAppServerClient(client => reconcileAppServerStructuredTurn({ client, ...invocation }));
    if (result.toolCalls.length) throw Object.assign(new Error('逐块归并 Agent 不得调用工具'), {
      code: 'MERGE_AGENT_TOOL_CALL_REJECTED', outcomeUnknown: false });
    return result.output;
  };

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
    recordThreadIdentity: invocation.recordThreadIdentity,
    recordIdentity: invocation.recordInvocationIdentity ?? null
  }));

  const reconcileProductionNoteTurn = async ({ threadId, turnId = null } = {}) => {
    if (typeof threadId !== 'string' || !threadId
      || turnId !== null && (typeof turnId !== 'string' || !turnId)) {
      throw new TypeError('production-note exact turn identity is required');
    }
    if (withAppServerClient !== null) {
      try {
        if (turnId === null) {
          const reading = await withAppServerClient(client => client.readThread(threadId, { includeTurns: true }));
          if (reading.thread.id !== threadId || reading.thread.turns?.length !== 1) return { status: 'outcome_unknown', threadId, turnId };
          turnId = reading.thread.turns[0].id;
        }
        const terminal = await withAppServerClient(
          (client) => readExactTerminal(client, threadId, turnId)
        );
        if (terminal?.turnStatus === 'completed') {
          try {
            const receipt = await withAppServerClient(client => reconcileAppServerStructuredTurn({ client, threadId, turnId, outputSchema: productionNoteOutputSchema }));
            return { ...terminal, output: receipt.output, toolCalls: receipt.toolCalls };
          } catch (error) {
            if (error.outcomeUnknown === false) return { ...terminal, turnStatus: 'completed_invalid' };
            throw error;
          }
        }
        if (terminal !== null) return terminal;
      } catch {
        // The durable exact identity remains blocked when the App Server cannot prove a terminal.
      }
    }
    return Object.freeze({ status: 'outcome_unknown', threadId, turnId });
  };

  const interruptProjectTurns = async ({
    projectId, retiredCalls = [], previousInterruptions = [], episodeSessions = []
  } = {}) => {
    const active = [...(activeTurnsByProject.get(projectId) ?? [])];
    for (const turn of active) {
      const error = new Error('SCREENPLAY_RUN_CANCELLED');
      error.code = 'SCREENPLAY_RUN_CANCELLED';
      // Reserve cancellation cleanup before abort wakes the active reader. The caller below
      // owns resolving any not-yet-persisted turn identity and issuing the remote request.
      turn.remoteInterruptRequested = true;
      turn.controller.abort(error);
    }
    // A dispatched RPC must reveal its identity before cancellation can claim it stopped.
    await Promise.allSettled(active.filter(turn => turn.pendingRequest).map(turn => turn.pendingRequest));
    if (withAppServerClient !== null) {
      await withAppServerClient(async (client) => Promise.all(active.map(async (turn) => {
        if (turn.threadId === null || turn.turnId !== null) return;
        await resolveOnlyTurn(client, turn);
      }))).catch(() => undefined);
    }
    const beforeIdentity = active.filter(({ threadId, turnId }) => (
      threadId === null || turnId === null
    )).map(turn => Object.freeze({
      status: (turn.nativeFamily || turn.appServerTurn) ? (!turn.dispatchAttempted ? 'dispatch_prevented' : 'dispatch_outcome_unknown') : 'interrupt_requested_before_identity',
      threadId: (turn.nativeFamily || turn.appServerTurn) ? turn.threadId : null, turnId: null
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
    const nativeRoots = new Set([...active.filter(turn => turn.nativeFamily).map(turn => turn.threadId),
      ...episodeSessions.map(session => session.parentThreadId),
      ...retiredCalls.filter(call => call.kind === 'episode').map(call => call.turns?.[0]?.threadId),
      ...previousInterruptions.filter(result => result.status === 'dispatch_outcome_unknown').map(result => result.threadId)].filter(Boolean));
    if (exactIdentities.length === 0 && nativeRoots.size === 0) return Object.freeze(beforeIdentity);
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
      remoteResults = await withAppServerClient(async (client) => {
        const familyResults = (await Promise.all([...nativeRoots].map(async threadId => {
          const results = await interruptNativeEpisodeFamily(client, threadId);
          const live = active.find(turn => turn.threadId === threadId);
          const session = episodeSessions.find(session => session.parentThreadId === threadId);
          const uncertain = !live && session?.pendingDispatch
            && !results.some(result => result.threadId === threadId && !session.turns.some(turn => turn.turnId === result.turnId));
          if (results.length) return uncertain ? [...results, { status: 'dispatch_outcome_unknown', threadId, turnId: null }] : results;
          return [{ status: uncertain ? 'dispatch_outcome_unknown' : 'dispatch_prevented', threadId, turnId: null }];
        }))).flat();
        const remaining = exactIdentities.filter(identity => !familyResults.some(turn => turn.threadId === identity.threadId && turn.turnId === identity.turnId));
        return [...familyResults, ...await Promise.all(remaining.map(async ({ threadId, turnId }) => {
          const previous = previousInterruptions.find((result) => (
            result?.threadId === threadId && result?.turnId === turnId
          ));
          return requestExactInterrupt(client, { threadId, turnId }, previous, { requireTerminalProof: true });
        }))];
      });
    } catch {
      remoteResults = [...exactIdentities.map(({ threadId, turnId }) => Object.freeze({
        status: 'outcome_unknown', threadId, turnId
      })), ...[...nativeRoots].filter(threadId => !exactIdentities.some(turn => turn.threadId === threadId))
        .map(threadId => ({ status: 'dispatch_outcome_unknown', threadId, turnId: null }))];
    }
    return Object.freeze([...beforeIdentity.filter(result => !result.threadId
      || !remoteResults.some(remote => remote.threadId === result.threadId)), ...remoteResults]);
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
    runMergeTurn,
    reconcileMergeTurn,
    runWorldTurn,
    runProductionNoteTurn,
    reconcileProductionNoteTurn,
    interruptProjectTurns,
    resolveWorldModelCapability,
    measureWorldInvocation
  });
};
