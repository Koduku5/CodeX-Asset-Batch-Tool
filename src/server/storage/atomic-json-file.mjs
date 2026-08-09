import { randomUUID } from 'node:crypto';
import { open, rename, rm } from 'node:fs/promises';

const SAFE_TOKEN = /^[A-Za-z0-9-]{8,100}$/u;

/**
 * Publish JSON with one same-directory rename. The old target remains readable
 * until that rename succeeds; a failed install therefore never creates a
 * target-missing rollback window.
 */
export async function writeJsonFileAtomic(target, value, {
  createToken = () => randomUUID(),
  renameImpl = rename,
  mode = 0o600,
} = {}) {
  if (typeof target !== 'string' || !target || typeof createToken !== 'function'
    || typeof renameImpl !== 'function') {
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
    await renameImpl(temporary, target);
    installed = true;
  } finally {
    await handle?.close().catch(() => {});
    if (!installed) await rm(temporary, { force: true }).catch(() => {});
  }
}
