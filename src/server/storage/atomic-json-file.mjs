import { randomUUID } from 'node:crypto';
import { open, rename, rm } from 'node:fs/promises';

const SAFE_TOKEN = /^[A-Za-z0-9-]{8,100}$/u;
const RETRYABLE_RENAME_CODES = new Set(['EACCES', 'EBUSY', 'EPERM']);
const DEFAULT_MAX_RENAME_RETRIES = process.platform === 'win32' ? 20 : 8;
const BASE_RENAME_RETRY_DELAY_MS = 25;
const MAX_RENAME_RETRY_DELAY_MS = 500;

const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

const replaceWithRetry = async (temporary, target, {
  renameImpl,
  delayImpl,
  maxRenameRetries,
}) => {
  for (let retry = 0; ; retry += 1) {
    try {
      await renameImpl(temporary, target);
      return;
    } catch (error) {
      if (!RETRYABLE_RENAME_CODES.has(error?.code) || retry >= maxRenameRetries) throw error;
      await delayImpl(Math.min(
        BASE_RENAME_RETRY_DELAY_MS * (2 ** retry),
        MAX_RENAME_RETRY_DELAY_MS,
      ));
    }
  }
};

/**
 * Publish JSON with one same-directory rename. The old target remains readable
 * until that rename succeeds; a failed install therefore never creates a
 * target-missing rollback window.
 */
export async function writeJsonFileAtomic(target, value, {
  createToken = () => randomUUID(),
  renameImpl = rename,
  delayImpl = delay,
  maxRenameRetries = DEFAULT_MAX_RENAME_RETRIES,
  mode = 0o600,
} = {}) {
  if (typeof target !== 'string' || !target || typeof createToken !== 'function'
    || typeof renameImpl !== 'function' || typeof delayImpl !== 'function'
    || !Number.isInteger(maxRenameRetries) || maxRenameRetries < 0) {
    throw new TypeError('atomic JSON writer dependencies are invalid');
  }
  const token = createToken();
  if (typeof token !== 'string' || !SAFE_TOKEN.test(token)) {
    throw new TypeError('createToken returned an invalid token');
  }
  const temporary = `${target}.tmp-${token}`;
  const serialized = `${JSON.stringify(value, null, 2)}\n`;
  let handle = null;
  let installed = false;
  try {
    handle = await open(temporary, 'wx', mode);
    await handle.writeFile(serialized, 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;
    await replaceWithRetry(temporary, target, {
      renameImpl,
      delayImpl,
      maxRenameRetries,
    });
    installed = true;
  } finally {
    await handle?.close().catch(() => {});
    if (!installed) await rm(temporary, { force: true }).catch(() => {});
  }
}
