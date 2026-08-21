import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';

import { projectExecutionChildEnvironment } from '../../../engine/scripts/lib/pipeline_runtime.mjs';
import {
  DEFAULT_SOFTWARE_SCRIPTS_ROOT,
  resolveSoftwareScriptFile
} from '../software-runtime-layout.mjs';
import { terminateProcessTree } from '../pipeline-task/process-tree.mjs';
import { validateReceiptErrorDetails } from './receipt-error-contract.mjs';


const MAX_DIAGNOSTIC_BYTES = 64 * 1024;
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_PENDING_REQUESTS = 6;
const PROTOCOL_VERSION = 'asset-resolver-v2';
const RESIDENT_RECEIPT = Symbol('resident-asset-engine-receipt');
const sessionsBySignal = new WeakMap();
const FALLBACK_TO_ONE_SHOT = Symbol('fallback-to-one-shot');
export const isResidentAssetEngineReceipt = (value) => Boolean(
  value && typeof value === 'object' && value[RESIDENT_RECEIPT] === true
);

export const markResidentAssetEngineReceipt = (value) => {
  if (value && typeof value === 'object') {
    Object.defineProperty(value, RESIDENT_RECEIPT, {
      configurable: false,
      enumerable: false,
      value: true,
      writable: false
    });
  }
  return value;
};

class AssetEngineResolverSession {
  constructor({ child, signal, onActivity }) {
    this.child = child;
    this.signal = signal;
    this.onActivity = onActivity;
    this.pending = new Map();
    this.waitingForSlot = [];
    this.stdoutBuffer = '';
    this.stderr = Buffer.alloc(0);
    this.ready = false;
    this.closed = false;
    this.closingExpected = false;
    this.closeError = null;
    this.cancelPromise = null;
    this.shutdownPromise = null;
    this.readyPromise = new Promise((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
    });
    this.closePromise = new Promise((resolve) => { this.closeResolve = resolve; });
    this.abortListener = () => {
      // The Python service is serial. Ask it to cancel first; closing the pipe
      // remains the fail-safe when a core operation is still in flight.
      const graceTimer = setTimeout(() => {
        this.terminate(this.signal?.reason ?? new Error('asset resolver cancellation timed out'));
      }, 3_000);
      graceTimer.unref?.();
      this.cancel()
        .then(() => this.shutdown())
        .catch(() => this.terminate(this.signal?.reason))
        .finally(() => clearTimeout(graceTimer));
    };
    this.bindProcess();
  }

  bindProcess() {
    this.child.stderr.on('data', (chunk) => {
      const combined = Buffer.concat([this.stderr, Buffer.from(chunk)]);
      this.stderr = combined.length > MAX_DIAGNOSTIC_BYTES
        ? combined.subarray(combined.length - MAX_DIAGNOSTIC_BYTES)
        : combined;
      this.onActivity?.();
    });
    this.child.stdout.on('data', (chunk) => {
      this.onActivity?.();
      this.stdoutBuffer += Buffer.from(chunk).toString('utf8');
      if (Buffer.byteLength(this.stdoutBuffer, 'utf8') > MAX_RESPONSE_BYTES) {
        this.fail(new Error('asset resolver response exceeded the fixed output limit'));
        return;
      }
      let newline = this.stdoutBuffer.indexOf('\n');
      while (newline >= 0) {
        const line = this.stdoutBuffer.slice(0, newline).replace(/\r$/u, '');
        this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
        if (line) this.receiveLine(line);
        newline = this.stdoutBuffer.indexOf('\n');
      }
    });
    this.child.stdin.on('error', (error) => {
      if (!this.closed) this.fail(error);
    });
    this.child.once('error', (error) => this.fail(error));
    this.child.once('close', (code, closeSignal) => {
      if (this.closed) {
        this.closeResolve();
        return;
      }
      if (this.closingExpected && code === 0 && !closeSignal) {
        this.closed = true;
        this.signal?.removeEventListener('abort', this.abortListener);
        this.closeResolve();
        return;
      }
      const detail = this.stderr.toString('utf8').trim();
      this.fail(new Error(
        `asset resolver exited with ${closeSignal ? `signal ${closeSignal}` : `code ${code ?? 1}`}${detail ? `: ${detail}` : ''}`
      ));
      this.closeResolve();
    });
    if (this.signal?.aborted) this.abortListener();
    else this.signal?.addEventListener('abort', this.abortListener, { once: true });
  }

  receiveLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch (error) {
      this.fail(new Error('asset resolver emitted malformed JSON', { cause: error }));
      return;
    }
    if (message?.event === 'ready') {
      if (this.ready || message.protocolVersion !== PROTOCOL_VERSION) {
        this.fail(new Error('asset resolver returned an invalid ready event'));
        return;
      }
      this.ready = true;
      this.readyResolve(message);
      return;
    }
    if (message?.event) return;
    const entry = this.pending.get(message?.requestId);
    if (!entry) {
      this.fail(new Error('asset resolver returned an unknown requestId'));
      return;
    }
    this.pending.delete(message.requestId);
    entry.removeAbort?.();
    this.releaseSlot();
    if (message.ok === true && message.result && typeof message.result === 'object') {
      entry.resolve(markResidentAssetEngineReceipt(message.result));
      return;
    }
    const detail = typeof message?.error?.message === 'string'
      ? message.error.message
      : 'asset resolver request failed';
    const error = new Error(detail);
    if (typeof message?.error?.code === 'string' && message.error.code) {
      error.code = message.error.code;
    }
    if (error.code === 'INVALID_AGENT_RECEIPT') {
      const details = validateReceiptErrorDetails(message?.error?.details);
      if (details) error.details = details;
    }
    entry.reject(error);
  }

  fail(error) {
    if (this.closed) return;
    this.closed = true;
    this.closeError = error instanceof Error ? error : new Error(String(error));
    if (!this.ready) this.readyReject(this.closeError);
    for (const entry of this.pending.values()) {
      entry.removeAbort?.();
      entry.reject(this.closeError);
    }
    this.pending.clear();
    for (const waiter of this.waitingForSlot.splice(0)) waiter.reject(this.closeError);
    this.signal?.removeEventListener('abort', this.abortListener);
    this.child.stdin.destroy();
    if (this.child.exitCode === null && this.child.signalCode === null) {
      terminateProcessTree(this.child, { force: true });
    }
  }

  terminate(reason = null) {
    this.fail(reason instanceof Error ? reason : new Error('asset resolver terminated'));
  }

  async waitUntilReady(timeoutMs = 60_000) {
    let timer;
    try {
      await Promise.race([
        this.readyPromise,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('asset resolver startup timed out')), timeoutMs);
          timer.unref?.();
        })
      ]);
      return this;
    } catch (error) {
      this.terminate(error);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async acquireSlot() {
    if (this.closed) throw this.closeError ?? new Error('asset resolver is closed');
    if (this.pending.size < MAX_PENDING_REQUESTS) return;
    await new Promise((resolve, reject) => this.waitingForSlot.push({ resolve, reject }));
  }

  releaseSlot() {
    this.waitingForSlot.shift()?.resolve();
  }

  async call(command, {
    stage = null,
    itemId = null,
    payload = null,
    requestSignal = this.signal,
    ignoreTaskAbort = false
  } = {}) {
    await this.waitUntilReady();
    await this.acquireSlot();
    if (this.closed) throw this.closeError ?? new Error('asset resolver is closed');
    if (!ignoreTaskAbort && requestSignal?.aborted) {
      this.releaseSlot();
      throw requestSignal.reason ?? new Error('asset resolver request aborted');
    }
    const requestId = randomUUID();
    const request = {
      protocolVersion: PROTOCOL_VERSION,
      requestId,
      op: command,
      stage,
      itemId,
      inputSha256: payload?.inputSha256 ?? null,
      payload
    };
    return new Promise((resolve, reject) => {
      let removeAbort = null;
      // The session-level task signal has a graceful cancel -> shutdown path.
      // Only an independent per-request signal may fail the whole serial
      // resolver immediately; binding the task signal here would bypass that
      // grace period as soon as any in-flight request observed the abort.
      if (!ignoreTaskAbort && requestSignal && requestSignal !== this.signal) {
        const onAbort = () => this.terminate(
          requestSignal.reason ?? new Error('asset resolver request aborted')
        );
        requestSignal.addEventListener('abort', onAbort, { once: true });
        removeAbort = () => requestSignal.removeEventListener('abort', onAbort);
      }
      this.pending.set(requestId, { resolve, reject, removeAbort });
      this.child.stdin.write(`${JSON.stringify(request)}\n`, 'utf8', (error) => {
        if (error && this.pending.has(requestId)) this.fail(error);
      });
    });
  }

  cancel() {
    if (this.closed) return Promise.resolve(null);
    this.cancelPromise ??= this.call('cancel', {
      ignoreTaskAbort: true,
      requestSignal: null
    });
    return this.cancelPromise;
  }

  shutdown() {
    if (this.shutdownPromise) return this.shutdownPromise;
    if (this.closed) return Promise.resolve();
    this.shutdownPromise = (async () => {
      try {
        this.closingExpected = true;
        await this.call('shutdown', { ignoreTaskAbort: true, requestSignal: null });
        this.child.stdin.end();
        const timer = setTimeout(
          () => this.terminate(new Error('asset resolver shutdown timed out')),
          5_000
        );
        timer.unref?.();
        try {
          await this.closePromise;
        } finally {
          clearTimeout(timer);
        }
        if (this.closeError) throw this.closeError;
      } catch (error) {
        this.terminate(error);
        throw error;
      }
    })();
    return this.shutdownPromise;
  }
}

const startSession = async ({
  projectRoot,
  softwareScriptsRoot = DEFAULT_SOFTWARE_SCRIPTS_ROOT,
  skillsRoot,
  signal,
  onActivity
}) => {
  const runner = await resolveSoftwareScriptFile(
    softwareScriptsRoot,
    ['commands', 'python.ps1']
  );
  const scriptPath = await resolveSoftwareScriptFile(
    softwareScriptsRoot,
    ['pipeline', 'asset_engine.py']
  );
  const argumentsList = [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
    runner, scriptPath, projectRoot, 'serve'
  ];
  if (skillsRoot !== null && skillsRoot !== undefined) {
    argumentsList.push('--skills-root', skillsRoot);
  }
  const child = spawn('powershell.exe', argumentsList, {
    cwd: projectRoot,
    env: projectExecutionChildEnvironment(process.env),
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe']
  });
  return new AssetEngineResolverSession({ child, signal, onActivity }).waitUntilReady();
};

const sessionKey = ({ projectRoot, softwareScriptsRoot, skillsRoot }) => (
  `${projectRoot}\u0000${softwareScriptsRoot ?? DEFAULT_SOFTWARE_SCRIPTS_ROOT}\u0000${skillsRoot ?? ''}`
);

const sessionFor = async (options) => {
  const { signal } = options;
  if (!signal || typeof signal.addEventListener !== 'function') return null;
  let sessions = sessionsBySignal.get(signal);
  if (!sessions) {
    if (signal.aborted) return null;
    sessions = new Map();
    sessionsBySignal.set(signal, sessions);
  }
  const key = sessionKey(options);
  let entry = sessions.get(key);
  if (entry === FALLBACK_TO_ONE_SHOT) return null;
  if (!entry) {
    if (signal.aborted) return null;
    entry = startSession(options);
    sessions.set(key, entry);
  }
  try {
    return await entry;
  } catch (error) {
    sessions.set(key, FALLBACK_TO_ONE_SHOT);
    if (signal.aborted) throw signal.reason ?? error;
    // The handshake fails before an operation is sent, so one-shot fallback
    // cannot duplicate a mutation.
    return null;
  }
};

const forgetSession = (options) => {
  const sessions = options.signal && sessionsBySignal.get(options.signal);
  sessions?.delete(sessionKey(options));
};

export const runResidentAssetEngineCommand = async (options) => {
  const {
    command,
    stage = null,
    itemId = null,
    payload = null,
    signal
  } = options;
  const session = await sessionFor(options);
  if (!session) return { handled: false, receipt: null };
  if (command === 'shutdown') {
    try {
      await session.shutdown();
      return {
        handled: true,
        receipt: markResidentAssetEngineReceipt({ ok: true, shutdown: true })
      };
    } finally {
      forgetSession(options);
    }
  }
  if (command === 'cancel') {
    return {
      handled: true,
      receipt: await session.cancel()
    };
  }
  return {
    handled: true,
    receipt: await session.call(command, {
      stage,
      itemId,
      payload,
      requestSignal: signal,
      ignoreTaskAbort: false
    })
  };
};
