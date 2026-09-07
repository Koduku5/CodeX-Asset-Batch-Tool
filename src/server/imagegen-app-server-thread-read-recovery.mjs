import {
  collectCodexAppServerV0150ImageGenerationEvidenceFromThreadRead
} from './codex-app-server/image-generation-evidence.mjs';

const TRANSIENT_THREAD_READ_CODES = new Set([
  'CODEX_IMAGEGEN_EVIDENCE_SNAPSHOT_NOT_TERMINAL',
  'CODEX_IMAGEGEN_EVIDENCE_SNAPSHOT_INCOMPLETE'
]);
const MISSING_COMPLETION_NOTIFICATION_POLL_FLOOR_MS = 5_000;

export const isTransientImagegenThreadReadError = (error) => (
  TRANSIENT_THREAD_READ_CODES.has(error?.code)
  || (error?.code === 'CODEX_IMAGEGEN_EVIDENCE_SNAPSHOT_AMBIGUOUS'
    && (error?.details?.candidateCount === 0
      || error?.details?.imageCandidateCount === 0))
);

export const imagegenFallbackReadDelay = ({
  hasCompletionNotification,
  intervalMs,
  remainingMs
}) => Math.min(
  !hasCompletionNotification && intervalMs > 0
    ? Math.max(intervalMs, MISSING_COMPLETION_NOTIFICATION_POLL_FLOOR_MS)
    : intervalMs,
  remainingMs
);

export const readImagegenThreadBeforeDeadline = async ({
  client,
  threadId,
  remainingMs,
  createDeadlineError
}) => {
  if (remainingMs <= 0) throw createDeadlineError();
  let deadlineTimer;
  try {
    return await Promise.race([
      Promise.resolve().then(() => client.readThread(threadId, { includeTurns: true })),
      new Promise((_, reject) => {
        deadlineTimer = setTimeout(() => reject(createDeadlineError()), remainingMs);
        deadlineTimer.unref?.();
      })
    ]);
  } finally {
    clearTimeout(deadlineTimer);
  }
};

export const recoverImagegenEvidenceFromThreadRead = ({
  threadId,
  turnId,
  itemId,
  threadReadResponse,
  startedAtMs,
  protocolToken,
  rawCompletedNotification = null,
  completedAtMs = Date.now()
}) => collectCodexAppServerV0150ImageGenerationEvidenceFromThreadRead({
  threadId,
  turnId,
  itemId,
  threadReadResponse,
  startedAtMs,
  rawCompletedNotification,
  completedAtMs: Math.max(startedAtMs, completedAtMs),
  protocolToken
});
