import {
  acquirePipelineLock,
  releasePipelineLock,
} from "./pipeline_runtime.mjs";

const DEFAULT_RETRIES = 40;
const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const retryDelay = (attempt) => 25 + Math.min(attempt, 10) * 10;

const retryPipelineLockOperation = async ({ retries, operation, timeoutMessage }) => {
  let lastError;
  for (let attempt = 0; attempt < retries; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (error?.code !== "PIPELINE_LOCKED") throw error;
      lastError = error;
      await sleep(retryDelay(attempt));
    }
  }
  throw lastError ?? new Error(timeoutMessage);
};

/**
 * Runs one short ImageGen queue mutation under the shared pipeline lock.
 * Generation and gallery revision use the same bounded acquisition and release
 * semantics so neither worker can silently drift into a weaker lock protocol.
 */
export const withImagegenPoolTransaction = async ({
  lockPath,
  lock,
  operation,
  retries = DEFAULT_RETRIES,
  acquireTimeoutMessage = "ImageGen 任务池短事务获取超时",
  releaseTimeoutMessage = "ImageGen 任务池短事务释放超时",
}) => {
  if (!lockPath || !lock || typeof operation !== "function") {
    throw new TypeError("ImageGen 任务池短事务参数无效");
  }
  const acquired = await retryPipelineLockOperation({
    retries,
    timeoutMessage: acquireTimeoutMessage,
    operation: () => acquirePipelineLock(lockPath, lock),
  });
  try {
    return await operation();
  } finally {
    const release = { token: acquired.token };
    if (typeof lock.executionId === "string" && lock.executionId) {
      release.executionId = lock.executionId;
    }
    await retryPipelineLockOperation({
      retries,
      timeoutMessage: releaseTimeoutMessage,
      operation: () => releasePipelineLock(lockPath, release),
    });
  }
};
