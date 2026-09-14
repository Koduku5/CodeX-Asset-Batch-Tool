import { spawn } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, parse, resolve } from 'node:path';

import { createCodexAppServerClient } from './codex-app-server/client.mjs';
import { CodexAppServerJsonlRpcConnection } from './codex-app-server/jsonl-rpc-connection.mjs';
import { createCodexChildEnvironment } from './codex-app-server/runtime-candidates.mjs';
import { safeKill } from './codex-app-server/manager-policy.mjs';

const MISSING_THREAD = /(?:thread not loaded|no rollout found for thread id)/iu;

const canonicalPath = (value, label) => {
  if (typeof value !== 'string' || !isAbsolute(value) || value.includes('\0')) {
    throw new TypeError(`${label} must be an absolute path`);
  }
  const normalized = resolve(value);
  if (normalized !== value || normalized === parse(normalized).root) {
    throw new TypeError(`${label} must be canonical and cannot be a filesystem root`);
  }
  return normalized;
};

const verifyOrdinaryPath = async (value, label, kind) => {
  const path = canonicalPath(value, label);
  const [info, target] = await Promise.all([lstat(path), realpath(path)]);
  if (info.isSymbolicLink() || resolve(target) !== path
    || (kind === 'file' ? !info.isFile() : !info.isDirectory())) {
    throw new Error(`${label} must be an ordinary ${kind}`);
  }
  return path;
};

const beforeDeadline = async (operation, timeoutMs) => {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(operation),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('source CODEX_HOME thread/read timed out')), timeoutMs);
        timer.unref?.();
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
};

/**
 * Reads an exact legacy rollout from the user's original Codex home without
 * importing desktop task storage into the isolated KA runtime. The ordinary
 * managed App Server remains authoritative; this path is used only when that
 * server proves the exact thread is absent from its isolated home.
 */
export const createCodexSourceThreadReader = ({
  sourceCodexHome,
  resolveCodexExecutable,
  environment = process.env,
  spawnImpl = spawn,
  timeoutMs = 5_000
}) => {
  const sourceHome = canonicalPath(sourceCodexHome, 'sourceCodexHome');
  if (typeof resolveCodexExecutable !== 'function'
    || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 15_000) {
    throw new TypeError('source thread reader options are invalid');
  }
  return async ({ threadId, includeTurns, primaryError }) => {
    if (!MISSING_THREAD.test(String(primaryError?.message ?? ''))) throw primaryError;
    if (typeof threadId !== 'string' || threadId.length < 1 || includeTurns !== true) {
      throw new TypeError('source thread reader requires an exact full thread read');
    }
    const [codexHome, executable] = await Promise.all([
      verifyOrdinaryPath(sourceHome, 'sourceCodexHome', 'directory'),
      Promise.resolve(resolveCodexExecutable()).then(
        (value) => verifyOrdinaryPath(value, 'Codex executable', 'file')
      )
    ]);
    const child = spawnImpl(executable, ['app-server', '--listen', 'stdio://'], {
      env: createCodexChildEnvironment(environment, codexHome),
      shell: false,
      windowsHide: true,
      detached: false,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    const connection = new CodexAppServerJsonlRpcConnection({ child });
    const client = createCodexAppServerClient({ connection });
    try {
      return await beforeDeadline(async () => {
        await client.initialize();
        return client.readThread(threadId, { includeTurns: true });
      }, timeoutMs);
    } finally {
      try { connection.close('source CODEX_HOME recovery read complete'); } catch { /* killed below */ }
      safeKill(child);
    }
  };
};
