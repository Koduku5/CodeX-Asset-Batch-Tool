import { rm } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

const retryable = new Set(['EBUSY', 'EMFILE', 'ENFILE', 'ENOTEMPTY', 'EPERM']);

// Node's recursive rm applies maxRetries independently at every tree level.
// A permanently inaccessible Windows leaf therefore multiplies retries across
// its ancestors. Keep the retry budget at the fixture root, and surface the
// original filesystem error if Windows never releases the object.
export async function removeTestTree(target, options = {}, {
  remove = rm, wait = delay, platform = process.platform,
} = {}) {
  const retry = platform === 'win32' && options.recursive === true;
  if (!retry) return remove(target, options);
  for (let attempt = 0; ; attempt++) {
    try { return await remove(target, { ...options, maxRetries: 0 }); }
    catch (error) {
      if (!retryable.has(error?.code) || attempt === 10) throw error;
      await wait((attempt + 1) * 100);
    }
  }
}
