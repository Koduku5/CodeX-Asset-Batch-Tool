import { rename } from 'node:fs/promises';


const RETRYABLE_RENAME_CODES = new Set(['EACCES', 'EBUSY', 'EPERM']);
const DEFAULT_MAX_RETRIES = 8;
const BASE_DELAY_MS = 25;
const MAX_DELAY_MS = 500;

const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

export const renameWithRetry = async (source, target, {
  renameImpl = rename,
  delayImpl = delay,
  maxRetries = DEFAULT_MAX_RETRIES
} = {}) => {
  for (let retry = 0; ; retry += 1) {
    try {
      await renameImpl(source, target);
      return;
    } catch (error) {
      if (!RETRYABLE_RENAME_CODES.has(error?.code) || retry >= maxRetries) throw error;
      await delayImpl(Math.min(BASE_DELAY_MS * (2 ** retry), MAX_DELAY_MS));
    }
  }
};
