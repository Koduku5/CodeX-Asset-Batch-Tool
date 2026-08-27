import { createTransportError } from './errors.mjs';

export const validateRpcMethod = (method) => {
  if (typeof method !== 'string' || method.length === 0 || method.length > 256
    || method.includes('\0') || method.includes('\r') || method.includes('\n')) {
    throw new TypeError('App Server method must be a non-empty single-line string');
  }
};

export class JsonlRpcWriter {
  constructor({ output, maxLineBytes, maxQueuedWrites, getContext, isConnectionClosed }) {
    this.output = output;
    this.maxLineBytes = maxLineBytes;
    this.maxQueuedWrites = maxQueuedWrites;
    this.getContext = getContext;
    this.isConnectionClosed = isConnectionClosed;
    this.writeTail = Promise.resolve();
    this.queuedWrites = 0;
    this.drainWaiters = new Set();
    this.closed = false;
  }

  encode(message, { method = null, requestId = null } = {}) {
    let json;
    try {
      json = JSON.stringify(message);
    } catch (cause) {
      throw createTransportError(
        'APP_SERVER_REQUEST_NOT_SERIALIZABLE',
        'Codex App Server request is not JSON serializable',
        this.getContext(),
        { cause, method, requestId, outcomeUnknown: false }
      );
    }
    if (typeof json !== 'string') {
      throw createTransportError(
        'APP_SERVER_REQUEST_NOT_SERIALIZABLE',
        'Codex App Server request is not JSON serializable',
        this.getContext(),
        { method, requestId, outcomeUnknown: false }
      );
    }
    const payload = Buffer.from(`${json}\n`, 'utf8');
    if (payload.byteLength - 1 > this.maxLineBytes) {
      throw createTransportError(
        'APP_SERVER_OUTBOUND_LINE_TOO_LARGE',
        'Codex App Server request exceeds the JSONL line safety limit',
        this.getContext(),
        {
          method,
          requestId,
          outcomeUnknown: false,
          details: { maxLineBytes: this.maxLineBytes }
        }
      );
    }
    return payload;
  }

  writeMessage(message, metadata = {}) {
    if (this.closed || this.isConnectionClosed()) {
      throw createTransportError(
        'APP_SERVER_CONNECTION_CLOSED',
        'Codex App Server connection is closed',
        this.getContext(),
        { ...metadata, outcomeUnknown: false }
      );
    }
    if (this.queuedWrites >= this.maxQueuedWrites) {
      throw createTransportError(
        'APP_SERVER_WRITE_QUEUE_LIMIT',
        'Codex App Server write queue limit reached',
        this.getContext(),
        {
          ...metadata,
          outcomeUnknown: false,
          details: { maxQueuedWrites: this.maxQueuedWrites }
        }
      );
    }
    const payload = this.encode(message, metadata);
    this.queuedWrites += 1;
    const operation = this.writeTail.then(() => this.writePayload(payload));
    this.writeTail = operation.catch(() => {});
    return operation.finally(() => { this.queuedWrites -= 1; });
  }

  writePayload(payload) {
    if (this.closed || this.isConnectionClosed()) {
      return Promise.reject(createTransportError(
        'APP_SERVER_CONNECTION_CLOSED',
        'Codex App Server connection is closed',
        this.getContext(),
        { outcomeUnknown: true }
      ));
    }
    let accepted;
    try {
      accepted = this.output.write(payload);
    } catch (cause) {
      return Promise.reject(cause);
    }
    if (accepted !== false) return Promise.resolve();
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error) => {
        if (settled) return;
        settled = true;
        this.output.removeListener?.('drain', onDrain);
        this.output.removeListener?.('error', onError);
        this.output.removeListener?.('close', onClose);
        this.drainWaiters.delete(cancel);
        if (error) reject(error);
        else resolve();
      };
      const onDrain = () => finish();
      const onError = (error) => finish(error);
      const onClose = () => finish(new Error('App Server stdin closed before drain'));
      const cancel = (error) => finish(error);
      this.drainWaiters.add(cancel);
      this.output.once?.('drain', onDrain);
      this.output.once?.('error', onError);
      this.output.once?.('close', onClose);
    });
  }

  close(error, { end = false } = {}) {
    if (this.closed) return;
    this.closed = true;
    for (const cancel of [...this.drainWaiters]) cancel(error);
    this.drainWaiters.clear();
    try {
      if (end) this.output.end?.();
      else this.output.destroy?.();
    } catch {
      // The process boundary owns the remaining containment.
    }
  }
}
