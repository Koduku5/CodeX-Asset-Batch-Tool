import { spawn } from 'node:child_process';

const IDENTITY_PREFIX = 'KA_IDENTITY|';

const parseIdentity = (line) => {
  if (!line.startsWith(IDENTITY_PREFIX)) return null;
  const [devExact, inoExact, sizeExact, birthtimeMs, ctimeMs, mtimeMs] = line
    .slice(IDENTITY_PREFIX.length)
    .split('|');
  if (![devExact, inoExact, sizeExact, birthtimeMs, ctimeMs, mtimeMs]
    .every((value) => typeof value === 'string' && value.length > 0)) return null;
  return Object.freeze({
    dev: Number(devExact),
    devExact,
    ino: Number(inoExact),
    inoExact,
    size: Number(sizeExact),
    sizeExact,
    birthtimeMs: Number(birthtimeMs),
    ctimeMs: Number(ctimeMs),
    mtimeMs: Number(mtimeMs)
  });
};

/**
 * Receive a creator-handle identity before acknowledging a Windows native
 * bridge. The child keeps its root/parent/object handles open until Node has
 * accepted the identity, closing the post-mutation/pre-return rename window.
 */
export const runWindowsNativeHandoff = ({
  encodedCommand,
  env,
  expectsIdentity,
  spawnProcess = spawn
}) => (
  new Promise((resolve, reject) => {
    const child = spawnProcess('powershell.exe', [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encodedCommand
    ], {
      windowsHide: true,
      stdio: expectsIdentity ? ['pipe', 'pipe', 'pipe'] : ['ignore', 'ignore', 'pipe'],
      env
    });
    let stdout = '';
    let stderr = '';
    let handoffIdentity = null;
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    if (expectsIdentity) {
      child.stdin.on('error', () => {});
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        if (handoffIdentity !== null) return;
        stdout += chunk;
        const newline = stdout.indexOf('\n');
        if (newline < 0) return;
        const identity = parseIdentity(stdout.slice(0, newline).trim());
        if (identity === null) return;
        handoffIdentity = identity;
        queueMicrotask(() => child.stdin.end('accepted\n'));
      });
    }
    child.once('error', reject);
    child.once('close', (exitCode) => {
      resolve(Object.freeze({ exitCode, identity: handoffIdentity, stderr }));
    });
  })
);
