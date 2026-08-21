const DEFAULT_RETRY_LIMIT = 3;

export const isRateLimitError = (error) => error?.code === 'CODEX_RATE_LIMITED'
  || /(?:\b429\b|rate[ _-]?limit|too many requests|requests per minute|tokens per minute)/iu
    .test(String(error?.message ?? error?.cause?.message ?? ''));

const errorChainText = (error) => {
  const messages = [];
  let current = error;
  for (let depth = 0; current && depth < 4; depth += 1) {
    if (typeof current.message === 'string') messages.push(current.message);
    current = current.cause;
  }
  return messages.join('\n');
};

export const isTransientCodexStartupError = (error) => error?.code === 'CODEX_AGENT_FAILED'
  && /codex_models_manager::manager[\s\S]*failed to refresh available models:[\s\S]*timeout waiting for child process to exit/iu
    .test(errorChainText(error));

const adaptiveRetryReason = (error) => {
  if (isRateLimitError(error)) return 'rate-limit';
  if (isTransientCodexStartupError(error)) return 'runtime-startup';
  return null;
};

const delay = (milliseconds, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) {
    reject(signal.reason ?? new Error('aborted'));
    return;
  }
  const onAbort = () => {
    clearTimeout(timer);
    reject(signal.reason ?? new Error('aborted'));
  };
  const timer = setTimeout(() => {
    signal?.removeEventListener('abort', onAbort);
    resolve();
  }, milliseconds);
  signal?.addEventListener('abort', onAbort, { once: true });
});

export async function runAdaptivePool(items, worker, {
  maxConcurrency,
  initialConcurrency = maxConcurrency,
  minConcurrency = 1,
  retryLimit = DEFAULT_RETRY_LIMIT,
  recoverySuccesses = 4,
  baseBackoffMs = 500,
  signal = null,
  onConcurrencyChange = () => {},
  onRetry = () => {}
} = {}) {
  if (!Array.isArray(items) || typeof worker !== 'function'
    || !Number.isInteger(maxConcurrency) || maxConcurrency < 1 || maxConcurrency > 16
    || !Number.isInteger(initialConcurrency) || initialConcurrency < minConcurrency
    || initialConcurrency > maxConcurrency
    || !Number.isInteger(minConcurrency) || minConcurrency < 1 || minConcurrency > maxConcurrency
    || !Number.isInteger(retryLimit) || retryLimit < 0 || retryLimit > 10
    || !Number.isInteger(recoverySuccesses) || recoverySuccesses < 1
    || !Number.isInteger(baseBackoffMs) || baseBackoffMs < 0) {
    throw new TypeError('invalid adaptive concurrency options');
  }
  if (!items.length) return Object.freeze([]);
  const queue = items.map((item, index) => ({ item, index, attempt: 0 }));
  const results = new Array(items.length);
  let active = 0;
  let limit = initialConcurrency;
  let concurrencyEpoch = 0;
  let successesSinceLimitChange = 0;
  let settled = false;
  let fatalError = null;

  return new Promise((resolve, reject) => {
    const fail = (error) => {
      if (settled || fatalError) return;
      fatalError = error;
      queue.length = 0;
    };
    const pump = () => {
      if (settled) return;
      if (signal?.aborted) {
        fail(signal.reason ?? new Error('aborted'));
      }
      if (!queue.length && active === 0) {
        settled = true;
        if (fatalError) reject(fatalError);
        else resolve(Object.freeze(results));
        return;
      }
      if (fatalError) return;
      while (active < limit && queue.length) {
        const task = queue.shift();
        const dispatchEpoch = concurrencyEpoch;
        active += 1;
        Promise.resolve().then(() => worker(task.item, {
          index: task.index, attempt: task.attempt + 1, concurrency: limit,
        })).then((value) => {
          results[task.index] = value;
          // Work launched before the latest throttle may finish successfully,
          // but it does not prove the reduced limit is healthy. Only work
          // dispatched in the current concurrency epoch can recover capacity.
          if (dispatchEpoch === concurrencyEpoch) successesSinceLimitChange += 1;
          if (dispatchEpoch === concurrencyEpoch && limit < maxConcurrency
            && successesSinceLimitChange >= recoverySuccesses) {
            limit += 1;
            concurrencyEpoch += 1;
            successesSinceLimitChange = 0;
            onConcurrencyChange({ concurrency: limit, reason: 'recovery' });
          }
        }).catch(async (error) => {
          if (fatalError || settled) return;
          const retryReason = adaptiveRetryReason(error);
          if (!retryReason || task.attempt >= retryLimit) {
            fail(error);
            return;
          }
          task.attempt += 1;
          const reduced = Math.max(minConcurrency, Math.floor(limit / 2));
          // A rate-limit at the minimum still invalidates any recovery streak.
          concurrencyEpoch += 1;
          successesSinceLimitChange = 0;
          if (reduced < limit) {
            limit = reduced;
            onConcurrencyChange({ concurrency: limit, reason: retryReason });
          }
          onRetry({
            item: task.item,
            attempt: task.attempt,
            concurrency: limit,
            reason: retryReason,
            error
          });
          try {
            const exponential = baseBackoffMs * (2 ** (task.attempt - 1));
            const jitter = baseBackoffMs > 0 ? Math.floor(Math.random() * baseBackoffMs) : 0;
            await delay(exponential + jitter, signal);
            if (!fatalError && !settled) queue.unshift(task);
          } catch (delayError) {
            fail(delayError);
          }
        }).finally(() => {
          active -= 1;
          pump();
        });
      }
    };
    pump();
  });
}
