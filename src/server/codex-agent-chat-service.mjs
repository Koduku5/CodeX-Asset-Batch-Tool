import { randomUUID } from 'node:crypto';

import { readCodexRuntimeConfig } from './codex-runtime-config.mjs';
import {
  DEFAULT_CHAT_IDLE_TIMEOUT_MS,
  DEFAULT_CHAT_TOTAL_TIMEOUT_MS,
  MAX_ACTIVITIES,
  MAX_MESSAGES,
  MAX_SESSIONS,
  boundedRetryLimit,
  boundedTimeout,
  canonicalProject,
  chatError,
  loadDefaultCodex,
  publicSession,
  safeText,
  validateMessage,
  validateMessageId,
  validateProjectId,
  validateSessionId
} from './codex-agent-chat/contracts.mjs';
import { createCodexAgentTurnRunner } from './codex-agent-chat/turn-runner.mjs';

export { CodexAgentChatError } from './codex-agent-chat/contracts.mjs';

const DEFAULT_CANCEL_SETTLE_TIMEOUT_MS = 2_000;
const MAX_CANCEL_SETTLE_TIMEOUT_MS = 10_000;

const waitForTurnSettlement = async (promises, timeoutMs) => {
  const pending = promises.filter((promise) => promise && typeof promise.then === 'function');
  if (!pending.length) return;
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });
  try {
    await Promise.race([Promise.allSettled(pending), timeout]);
  } finally {
    clearTimeout(timer);
  }
};

export function createCodexAgentChatService({
  resolveProjectRoot,
  createCodex = loadDefaultCodex,
  readRuntimeConfig = readCodexRuntimeConfig,
  writeRuntimeConfig = null,
  sessionStore = null,
  now = () => new Date(),
  createId = () => randomUUID(),
  idleTimeoutMs,
  totalTimeoutMs,
  networkRetryLimit,
  cancelSettleTimeoutMs = DEFAULT_CANCEL_SETTLE_TIMEOUT_MS
} = {}) {
  if (typeof resolveProjectRoot !== 'function'
    || typeof createCodex !== 'function'
    || typeof readRuntimeConfig !== 'function'
    || (writeRuntimeConfig !== null && typeof writeRuntimeConfig !== 'function')
    || (sessionStore !== null && (typeof sessionStore.get !== 'function'
      || typeof sessionStore.set !== 'function' || typeof sessionStore.forget !== 'function'))
    || typeof now !== 'function'
    || typeof createId !== 'function') {
    throw new TypeError('Agent chat service dependencies must be functions');
  }
  if (!Number.isInteger(cancelSettleTimeoutMs)
    || cancelSettleTimeoutMs < 10
    || cancelSettleTimeoutMs > MAX_CANCEL_SETTLE_TIMEOUT_MS) {
    throw new TypeError('cancelSettleTimeoutMs must be an integer from 10 through 10000');
  }
  const idleTimeout = boundedTimeout(
    idleTimeoutMs,
    DEFAULT_CHAT_IDLE_TIMEOUT_MS,
    'idleTimeoutMs'
  );
  const totalTimeout = boundedTimeout(
    totalTimeoutMs,
    DEFAULT_CHAT_TOTAL_TIMEOUT_MS,
    'totalTimeoutMs'
  );
  const retryLimit = boundedRetryLimit(networkRetryLimit);
  const sessions = new Map();
  let shuttingDown = false;

  const timestamp = () => {
    const value = now();
    const date = value instanceof Date ? value : new Date(value);
    if (!Number.isFinite(date.getTime())) throw new TypeError('now() must return a valid date');
    return date.toISOString();
  };
  const nextId = (prefix) => `${prefix}-${createId()}`;
  const touch = (session) => { session.updatedAt = timestamp(); };
  const callSessionStore = async (method, input) => {
    if (!sessionStore) return null;
    try {
      return await sessionStore[method](input);
    } catch (error) {
      throw chatError(
        typeof error?.code === 'string' ? error.code : 'CHAT_HISTORY_UNAVAILABLE',
        typeof error?.message === 'string' ? error.message : 'Agent 对话历史不可用',
        Number.isInteger(error?.status) ? error.status : 503,
        error
      );
    }
  };
  const persistSession = async (session) => {
    await callSessionStore('set', { projectId: session.projectId, session: publicSession(session) });
  };

  const appendActivity = (session, kind, text) => {
    const safe = safeText(text, 500, session.projectRoot);
    if (!safe) return;
    const previous = session.activities.at(-1);
    if (previous?.kind === kind && previous.text === safe) return;
    session.activities.push({
      activityId: nextId('activity'),
      kind,
      text: safe,
      createdAt: timestamp()
    });
    if (session.activities.length > MAX_ACTIVITIES) {
      session.activities.splice(0, session.activities.length - MAX_ACTIVITIES);
    }
    touch(session);
  };

  const getOwnedSession = (projectIdInput, sessionIdInput) => {
    const projectId = validateProjectId(projectIdInput);
    const sessionId = validateSessionId(sessionIdInput);
    const session = sessions.get(sessionId);
    if (!session || session.projectId !== projectId) {
      throw chatError('CHAT_SESSION_NOT_FOUND', 'Agent 对话不存在', 404);
    }
    return session;
  };

  const loadOwnedSession = async (projectIdInput, sessionIdInput) => {
    const projectId = validateProjectId(projectIdInput);
    const sessionId = validateSessionId(sessionIdInput);
    const existing = sessions.get(sessionId);
    if (existing?.projectId === projectId) return existing;
    const stored = await callSessionStore('get', { projectId });
    if (!stored || stored.sessionId !== sessionId || stored.projectId !== projectId) {
      throw chatError('CHAT_SESSION_NOT_FOUND', 'Agent 对话不存在', 404);
    }
    const projectRoot = await canonicalProject(await resolveProjectRoot(projectId));
    const restored = {
      ...structuredClone(stored),
      projectRoot,
      codex: null,
      thread: null,
      controller: null,
      activePromise: null,
      turnCleanupPromise: null,
      cancelRequestedController: null
    };
    sessions.set(sessionId, restored);
    return restored;
  };

  const pruneSessions = () => {
    if (sessions.size < MAX_SESSIONS) return;
    for (const [sessionId, session] of sessions) {
      if (sessions.size < MAX_SESSIONS) break;
      if (session.status !== 'running') sessions.delete(sessionId);
    }
    if (sessions.size >= MAX_SESSIONS) {
      throw chatError('CHAT_SESSION_LIMIT', '当前 Agent 对话较多，请稍后重试', 503);
    }
  };

  const runTurn = createCodexAgentTurnRunner({
    createCodex,
    idleTimeout,
    totalTimeout,
    retryLimit,
    appendActivity,
    nextId,
    timestamp,
    touch,
    persistSession
  });

  const startMessage = async ({
    projectId: projectIdInput,
    sessionId: sessionIdInput = null,
    message
  }) => {
    if (shuttingDown) {
      throw chatError('CHAT_SERVICE_STOPPING', '软件正在退出，不能开始新对话', 503);
    }
    const projectId = validateProjectId(projectIdInput);
    const userMessage = validateMessage(message);
    let session;
    let firstTurn = false;
    let createdNew = false;
    if (sessionIdInput === null) {
      pruneSessions();
      const projectRoot = await canonicalProject(await resolveProjectRoot(projectId));
      const createdAt = timestamp();
      session = {
        sessionId: nextId('chat'),
        projectId,
        projectRoot,
        status: 'idle',
        createdAt,
        updatedAt: createdAt,
        runtimeConfig: await readRuntimeConfig(),
        messages: [],
        activities: [],
        error: null,
        codex: null,
        thread: null,
        controller: null,
        activePromise: null,
        turnCleanupPromise: null,
        cancelRequestedController: null
      };
      sessions.set(session.sessionId, session);
      firstTurn = true;
      createdNew = true;
    } else {
      session = await loadOwnedSession(projectId, sessionIdInput);
    }
    if (session.status === 'running') {
      throw chatError('CHAT_TURN_BUSY', '上一条 Agent 消息仍在处理中', 409);
    }
    if (session.messages.length >= MAX_MESSAGES) {
      throw chatError('CHAT_MESSAGE_LIMIT', '当前对话较长，请新建对话后继续', 409);
    }
    const startsNewThread = !session.thread;
    const replayMessages = startsNewThread ? structuredClone(session.messages) : [];
    const previous = {
      messages: structuredClone(session.messages),
      activities: structuredClone(session.activities),
      status: session.status,
      error: session.error,
      updatedAt: session.updatedAt
    };
    session.messages.push({
      messageId: nextId('message'),
      role: 'user',
      text: userMessage,
      createdAt: timestamp(),
      proposal: null,
      proposalConfirmed: false
    });
    session.activities = [];
    session.status = 'running';
    session.error = null;
    const controller = new AbortController();
    session.controller = controller;
    session.cancelRequestedController = null;
    touch(session);
    try {
      await persistSession(session);
    } catch (error) {
      session.messages = previous.messages;
      session.activities = previous.activities;
      session.status = previous.status;
      session.error = previous.error;
      session.updatedAt = previous.updatedAt;
      session.controller = null;
      if (createdNew) sessions.delete(session.sessionId);
      throw chatError('CHAT_HISTORY_WRITE_FAILED', 'Agent 对话历史无法写入项目缓存', 503, error);
    }
    session.activePromise = runTurn(session, userMessage, {
      firstTurn: firstTurn || startsNewThread,
      replayMessages
    }, controller);
    return publicSession(session);
  };

  const getSession = ({ projectId, sessionId }) => (
    publicSession(getOwnedSession(projectId, sessionId))
  );

  const cancelSession = async ({ projectId, sessionId }) => {
    const session = getOwnedSession(projectId, sessionId);
    const turnController = session.controller ?? session.cancelRequestedController;
    const activePromise = session.activePromise;
    const turnCleanupPromise = session.turnCleanupPromise;
    const cancelWasRequested = session.status === 'running' && Boolean(turnController);
    if (cancelWasRequested) {
      session.cancelRequestedController = turnController;
      turnController.abort();
    }
    await waitForTurnSettlement(
      [activePromise, turnCleanupPromise],
      cancelSettleTimeoutMs
    );
    if (cancelWasRequested && session.cancelRequestedController === turnController) {
      if (session.controller === turnController) session.controller = null;
      session.cancelRequestedController = null;
      session.status = 'cancelled';
      session.error = null;
      appendActivity(session, 'status', 'Agent 对话已由用户停止');
    }
    await persistSession(session);
    return publicSession(session);
  };

  const confirmProposal = async ({ projectId, sessionId, messageId: messageIdInput }) => {
    const messageId = validateMessageId(messageIdInput);
    const session = await loadOwnedSession(projectId, sessionId);
    const message = session.messages.find((item) => item.messageId === messageId);
    if (!message || message.role !== 'assistant' || !message.proposal) {
      throw chatError('CHAT_PROPOSAL_NOT_FOUND', 'Agent 操作建议不存在', 404);
    }
    if (message.proposalConfirmed === true) return publicSession(session);
    const previousUpdatedAt = session.updatedAt;
    message.proposalConfirmed = true;
    touch(session);
    try {
      await persistSession(session);
    } catch (error) {
      message.proposalConfirmed = false;
      session.updatedAt = previousUpdatedAt;
      throw chatError('CHAT_HISTORY_WRITE_FAILED', 'Agent 操作建议确认状态无法写入项目缓存', 503, error);
    }
    return publicSession(session);
  };

  const getLatestSession = async ({ projectId: projectIdInput }) => {
    const projectId = validateProjectId(projectIdInput);
    const current = [...sessions.values()]
      .filter((session) => session.projectId === projectId)
      .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))[0];
    if (current) return publicSession(current);
    return callSessionStore('get', { projectId });
  };

  const forgetLatestSession = async ({ projectId: projectIdInput }) => {
    const projectId = validateProjectId(projectIdInput);
    if ([...sessions.values()].some((session) => session.projectId === projectId && session.status === 'running')) {
      throw chatError('CHAT_TURN_BUSY', '上一条 Agent 消息仍在处理中', 409);
    }
    for (const [sessionId, session] of sessions) {
      if (session.projectId === projectId) sessions.delete(sessionId);
    }
    return sessionStore
      ? callSessionStore('forget', { projectId })
      : { projectId, forgotten: true };
  };

  const getRuntimeConfig = async () => readRuntimeConfig();
  const updateRuntimeConfig = async (input) => {
    if (!writeRuntimeConfig) {
      throw chatError(
        'CODEX_RUNTIME_CONFIG_READ_ONLY',
        '当前运行方式不能保存 Codex 模型配置',
        503
      );
    }
    return writeRuntimeConfig(input);
  };
  const shutdown = async () => {
    shuttingDown = true;
    const pending = [];
    for (const session of sessions.values()) {
      if (session.status === 'running') {
        session.status = 'cancelled';
        session.controller?.abort();
      }
      if (session.activePromise) pending.push(session.activePromise);
    }
    await Promise.allSettled(pending);
  };

  return Object.freeze({
    startMessage,
    getSession,
    cancelSession,
    confirmProposal,
    getLatestSession,
    forgetLatestSession,
    getRuntimeConfig,
    updateRuntimeConfig,
    shutdown
  });
}
