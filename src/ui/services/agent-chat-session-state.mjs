import {
  safeStorageReadJson,
  safeStorageWriteJson,
} from './safe-web-storage.mjs';
import { areJsonDtosEqual } from './json-dto-equality.mjs';

export const AGENT_CHAT_SESSION_STORAGE_KEY = 'ka-prompt-studio.agent-chat-sessions.v1';
const PROJECT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
const SESSION_ID_PATTERN = /^chat-[a-f0-9-]{36}$/u;
const MAX_STORED_SESSIONS = 64;

export function readStoredAgentSessions(storage) {
  const value = safeStorageReadJson(AGENT_CHAT_SESSION_STORAGE_KEY, {}, storage);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value)
    .filter(([projectId, sessionId]) => PROJECT_ID_PATTERN.test(projectId)
      && typeof sessionId === 'string' && SESSION_ID_PATTERN.test(sessionId))
    .slice(-MAX_STORED_SESSIONS));
}

export function rememberAgentSession(projectId, sessionId, storage) {
  if (!PROJECT_ID_PATTERN.test(String(projectId || '')) || !SESSION_ID_PATTERN.test(String(sessionId || ''))) {
    return false;
  }
  const current = readStoredAgentSessions(storage);
  delete current[projectId];
  const entries = [...Object.entries(current), [projectId, sessionId]].slice(-MAX_STORED_SESSIONS);
  return safeStorageWriteJson(AGENT_CHAT_SESSION_STORAGE_KEY, Object.fromEntries(entries), storage);
}

export function forgetAgentSession(projectId, storage) {
  const current = readStoredAgentSessions(storage);
  if (!Object.hasOwn(current, projectId)) return true;
  delete current[projectId];
  return safeStorageWriteJson(AGENT_CHAT_SESSION_STORAGE_KEY, current, storage);
}

export function shouldReplaceAgentSession(current, incoming) {
  if (!current || current.sessionId !== incoming?.sessionId) return true;
  const currentTerminal = current.status !== 'running';
  const incomingTerminal = incoming.status !== 'running';
  if (currentTerminal !== incomingTerminal) return incomingTerminal;
  const currentTime = Date.parse(current.updatedAt);
  const incomingTime = Date.parse(incoming.updatedAt);
  if (Number.isFinite(currentTime) && Number.isFinite(incomingTime)) {
    if (incomingTime < currentTime) return false;
    if (incomingTime > currentTime) return true;
  }
  return true;
}

export async function followAgentSession({
  projectId,
  initialSession,
  getSession,
  onSession,
  isActive = () => true,
  wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
  retryLimit = 5,
  pollIntervalMs = 650,
}) {
  let current = initialSession;
  let failures = 0;
  while (current?.status === 'running' && isActive(current)) {
    await wait(failures
      ? Math.min(5000, pollIntervalMs * (2 ** Math.min(failures, 3)))
      : pollIntervalMs);
    if (!isActive(current)) return current;
    let next;
    try {
      next = await getSession({ projectId, sessionId: current.sessionId });
    } catch (error) {
      failures += 1;
      if (failures > retryLimit) throw error;
      continue;
    }
    if (!isActive(next)) return current;
    const changed = !areJsonDtosEqual(current, next);
    current = next;
    failures = 0;
    if (changed) onSession(current);
  }
  return current;
}
