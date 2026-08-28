import { EventEmitter } from 'node:events';

import {
  CodexAppServerTransportError,
  createTransportError,
  requestScopedTransportError
} from './errors.mjs';
import { BoundedStderrBuffer } from './bounded-stderr-buffer.mjs';
import { bindConnectionStreams } from './connection-stream-binding.mjs';
import { JsonlRpcWriter, validateRpcMethod } from './jsonl-rpc-writer.mjs';
import { createAppServerNotificationRouter } from './notification-router.mjs';
import {
  dispatchRpcMessage,
  respondUnsupportedServerRequest,
  settleRpcResponse
} from './rpc-message-session.mjs';
import { StrictJsonlObjectDecoder } from './strict-jsonl-decoder.mjs';
import { positiveSafeInteger } from './transport-values.mjs';

// ImageGen item/completed and thread/read payloads include the generated PNG
// as base64 in one JSONL record. Keep the transport bound aligned with the
// audited evidence payload bound so normal generated images reach the evidence
// observer without turning the connection into an unbounded decoder.
const DEFAULT_MAX_LINE_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_OUTBOUND_LINE_BYTES = 1024 * 1024;
const DEFAULT_MAX_QUEUED_NOTIFICATION_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_CONCURRENT_REQUESTS = 32;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_STDERR_BYTES = 64 * 1024;
const DEFAULT_MAX_QUEUED_WRITES = 128;
const MAX_NOTIFICATION_METHOD_LENGTH = 256;
const MAX_NOTIFICATION_IDENTIFIER_LENGTH = 512;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/u;
const NOTIFICATION_FILTER_FIELDS = new Set(['method', 'threadId', 'turnId', 'itemId']);

const isPlainRecord = (value) => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

const boundedNotificationFilterString = (value, label, maxLength) => {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength
    || CONTROL_CHARACTERS.test(value)) {
    throw new TypeError(`${label} must be a non-empty control-safe string`);
  }
  return value;
};

const normalizeNotificationFilter = (filter) => {
  if (typeof filter === 'string') {
    return Object.freeze({
      method: boundedNotificationFilterString(
        filter,
        'notification method',
        MAX_NOTIFICATION_METHOD_LENGTH
      )
    });
  }
  if (!isPlainRecord(filter)) {
    throw new TypeError('notification filter must be a method or plain filter object');
  }
  const normalized = {};
  for (const key of Object.keys(filter)) {
    if (!NOTIFICATION_FILTER_FIELDS.has(key)) {
      throw new TypeError(`notification filter contains unknown field: ${key}`);
    }
    normalized[key] = boundedNotificationFilterString(
      filter[key],
      `notification ${key}`,
      key === 'method' ? MAX_NOTIFICATION_METHOD_LENGTH : MAX_NOTIFICATION_IDENTIFIER_LENGTH
    );
  }
  return Object.freeze(normalized);
};

export class CodexAppServerJsonlRpcConnection extends EventEmitter {
  constructor(options = {}) {
    super();
    this.child = options.child ?? null;
    this.input = options.input ?? this.child?.stdout;
    this.output = options.output ?? this.child?.stdin;
    this.errorInput = options.errorInput ?? this.child?.stderr ?? null;
    if (!this.input || typeof this.input.on !== 'function') {
      throw new TypeError('App Server connection requires a readable input stream');
    }
    if (!this.output || typeof this.output.write !== 'function') {
      throw new TypeError('App Server connection requires a writable output stream');
    }
    const generation = options.runtimeGeneration ?? null;
    if (generation !== null && (typeof generation !== 'string' || generation.length === 0)) {
      throw new TypeError('runtimeGeneration must be null or a non-empty string');
    }
    const epoch = options.connectionEpoch ?? 0;
    if (!Number.isSafeInteger(epoch) && (typeof epoch !== 'string' || epoch.length === 0)) {
      throw new TypeError('connectionEpoch must be a safe integer or non-empty string');
    }
    this._runtimeGeneration = generation;
    this.connectionEpoch = epoch;
    this.maxLineBytes = positiveSafeInteger(
      options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES,
      'maxLineBytes'
    );
    this.maxOutboundLineBytes = positiveSafeInteger(
      options.maxOutboundLineBytes
        ?? Math.min(this.maxLineBytes, DEFAULT_MAX_OUTBOUND_LINE_BYTES),
      'maxOutboundLineBytes'
    );
    this.maxQueuedNotificationBytes = positiveSafeInteger(
      options.maxQueuedNotificationBytes ?? DEFAULT_MAX_QUEUED_NOTIFICATION_BYTES,
      'maxQueuedNotificationBytes'
    );
    this.maxConcurrentRequests = positiveSafeInteger(
      options.maxConcurrentRequests ?? DEFAULT_MAX_CONCURRENT_REQUESTS,
      'maxConcurrentRequests'
    );
    this.requestTimeoutMs = positiveSafeInteger(
      options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      'requestTimeoutMs'
    );
    this.maxStderrBytes = positiveSafeInteger(
      options.maxStderrBytes ?? DEFAULT_MAX_STDERR_BYTES,
      'maxStderrBytes',
      { allowZero: true }
    );
    this.maxQueuedWrites = positiveSafeInteger(
      options.maxQueuedWrites ?? Math.max(DEFAULT_MAX_QUEUED_WRITES, this.maxConcurrentRequests),
      'maxQueuedWrites'
    );
    this.nextRequestId = positiveSafeInteger(options.initialRequestId ?? 1, 'initialRequestId');
    this.killOnClose = options.killOnClose !== false;
    this.isCurrentEpoch = typeof options.isCurrentEpoch === 'function'
      ? options.isCurrentEpoch
      : () => true;
    this.onNotification = typeof options.onNotification === 'function'
      ? options.onNotification
      : null;
    this.onClose = typeof options.onClose === 'function' ? options.onClose : null;
    this.onProtocolError = typeof options.onProtocolError === 'function'
      ? options.onProtocolError
      : null;
    this.notificationRouter = options.notificationRouter
      ?? createAppServerNotificationRouter(options.notificationRouterOptions);
    this.ownsNotificationRouter = options.notificationRouter === undefined;
    this.notificationSubscriptions = new Set();
    this.pending = new Map();
    this.queuedNotificationBytes = 0;
    this._closed = false;
    this.processExit = null;
    this.stderrBuffer = new BoundedStderrBuffer(this.maxStderrBytes);
    this.writer = new JsonlRpcWriter({
      output: this.output,
      maxLineBytes: this.maxOutboundLineBytes,
      maxQueuedWrites: this.maxQueuedWrites,
      getContext: () => this.context(),
      isConnectionClosed: () => this._closed
    });

    this.decoder = new StrictJsonlObjectDecoder({
      maxLineBytes: this.maxLineBytes,
      onObject: (message) => this.handleMessage(message)
    });
    this.notificationForwarderActive = true;
    const forwarderEpoch = this.connectionEpoch;
    this.removeNotificationForwarder = this.notificationRouter.subscribe({}, (notification, route) => {
      if (!this.notificationForwarderActive || this._closed
        || this.connectionEpoch !== forwarderEpoch || !this.epochIsCurrent()) {
        return;
      }
      if (this.onNotification) {
        try {
          this.onNotification(notification, route);
        } catch (error) {
          this.safeEmit('listenerError', error, { event: 'notification', notification, route });
        }
      }
      this.safeEmit('notification', notification, route);
    });

    this.detachStreamListeners = bindConnectionStreams(this);
  }

  get runtimeGeneration() {
    return this._runtimeGeneration;
  }

  get closed() {
    return this._closed;
  }

  get pendingCount() {
    return this.pending.size;
  }

  get queuedWriteCount() {
    return this.writer.queuedWrites;
  }

  subscribeNotifications(filter, listener) {
    if (this._closed) {
      throw createTransportError(
        'APP_SERVER_CONNECTION_CLOSED',
        'Cannot subscribe through a closed Codex App Server connection',
        this.context(),
        { outcomeUnknown: false }
      );
    }
    if (!this.epochIsCurrent()) {
      throw createTransportError(
        'APP_SERVER_STALE_CONNECTION_EPOCH',
        'Cannot subscribe through a stale Codex App Server connection epoch',
        this.context(),
        { outcomeUnknown: false }
      );
    }
    if (typeof listener !== 'function') {
      throw new TypeError('notification listener must be a function');
    }
    const fixedFilter = normalizeNotificationFilter(filter);
    const subscriptionEpoch = this.connectionEpoch;
    let active = true;
    const removeFromRouter = this.notificationRouter.subscribe(
      fixedFilter,
      async (notification, route) => {
        if (!active || this._closed || this.connectionEpoch !== subscriptionEpoch
          || !this.epochIsCurrent()) {
          return;
        }
        return listener(notification, route);
      }
    );
    const unsubscribe = () => {
      if (!active) return false;
      active = false;
      this.notificationSubscriptions.delete(unsubscribe);
      return removeFromRouter();
    };
    this.notificationSubscriptions.add(unsubscribe);
    return unsubscribe;
  }

  bindRuntimeGeneration(nextGeneration) {
    if (typeof nextGeneration !== 'string' || nextGeneration.length === 0) {
      throw new TypeError('runtimeGeneration must be a non-empty string');
    }
    if (this._runtimeGeneration === nextGeneration) return nextGeneration;
    if (this._runtimeGeneration !== null) {
      throw new CodexAppServerTransportError(
        'APP_SERVER_RUNTIME_GENERATION_ALREADY_BOUND',
        'Codex App Server runtime generation is already bound',
        this.context({ outcomeUnknown: false })
      );
    }
    if (this.pending.size > 0) {
      throw new CodexAppServerTransportError(
        'APP_SERVER_RUNTIME_GENERATION_BIND_BUSY',
        'Cannot bind the runtime generation while requests are pending',
        this.context({ outcomeUnknown: false })
      );
    }
    this._runtimeGeneration = nextGeneration;
    return nextGeneration;
  }

  setRuntimeGeneration(nextGeneration) {
    return this.bindRuntimeGeneration(nextGeneration);
  }

  context(overrides = {}) {
    return {
      runtimeGeneration: this._runtimeGeneration,
      connectionEpoch: this.connectionEpoch,
      ...overrides
    };
  }

  epochIsCurrent() {
    try {
      return this.isCurrentEpoch(this.connectionEpoch) === true;
    } catch {
      return false;
    }
  }

  safeEmit(event, ...args) {
    for (const listener of this.rawListeners(event)) {
      try {
        listener.apply(this, args);
      } catch {
        // Observers cannot corrupt the protocol transport.
      }
    }
  }

  allocateRequestId() {
    if (this.nextRequestId > Number.MAX_SAFE_INTEGER) {
      throw createTransportError(
        'APP_SERVER_REQUEST_ID_EXHAUSTED',
        'Codex App Server request identifiers are exhausted',
        this.context()
      );
    }
    const requestId = this.nextRequestId;
    this.nextRequestId += 1;
    return requestId;
  }

  request(method, params = {}, options = {}) {
    let requestId;
    let timeoutMs;
    let writePromise;
    try {
      validateRpcMethod(method);
      if (this._closed) {
        throw createTransportError(
          'APP_SERVER_CONNECTION_CLOSED',
          'Codex App Server connection is closed',
          this.context(),
          { method, outcomeUnknown: false }
        );
      }
      if (!this.epochIsCurrent()) {
        throw createTransportError(
          'APP_SERVER_STALE_CONNECTION_EPOCH',
          'Cannot send a request through a stale Codex App Server connection epoch',
          this.context(),
          { method, outcomeUnknown: false }
        );
      }
      if (this.pending.size >= this.maxConcurrentRequests) {
        throw createTransportError(
          'APP_SERVER_CONCURRENCY_LIMIT',
          'Codex App Server request concurrency limit reached',
          this.context(),
          {
            method,
            outcomeUnknown: false,
            details: { maxConcurrentRequests: this.maxConcurrentRequests }
          }
        );
      }
      timeoutMs = options?.timeoutMs ?? this.requestTimeoutMs;
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
        throw new TypeError('request timeoutMs must be a positive safe integer');
      }
      requestId = this.allocateRequestId();
      writePromise = this.writer.writeMessage(
        { id: requestId, method, params },
        { method, requestId }
      );
    } catch (error) {
      return Promise.reject(error);
    }

    const response = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        if (!this.pending.has(requestId)) return;
        this.failConnection(
          'APP_SERVER_REQUEST_TIMEOUT',
          'Codex App Server request timed out before a response was proven',
          {
            triggerRequestId: requestId,
            triggerMethod: method,
            details: { timeoutMs }
          }
        );
      }, timeoutMs);
      timeout.unref?.();
      this.pending.set(requestId, { requestId, method, resolve, reject, timeout });
    });

    writePromise.catch((cause) => {
      if (this._closed) return;
      this.failConnection(
        'APP_SERVER_STDIN_ERROR',
        'Codex App Server request could not be written',
        { cause, triggerRequestId: requestId, triggerMethod: method }
      );
    });
    return response;
  }

  notify(method, params = {}) {
    let writePromise;
    try {
      validateRpcMethod(method);
      if (this._closed) {
        throw createTransportError(
          'APP_SERVER_CONNECTION_CLOSED',
          'Codex App Server connection is closed',
          this.context(),
          { method, outcomeUnknown: false }
        );
      }
      if (!this.epochIsCurrent()) {
        throw createTransportError(
          'APP_SERVER_STALE_CONNECTION_EPOCH',
          'Cannot send a notification through a stale Codex App Server connection epoch',
          this.context(),
          { method, outcomeUnknown: false }
        );
      }
      writePromise = this.writer.writeMessage({ method, params }, { method, requestId: null });
    } catch (error) {
      return Promise.reject(error);
    }
    return writePromise.catch((cause) => {
      if (!this._closed) {
        this.failConnection(
          'APP_SERVER_STDIN_ERROR',
          'Codex App Server notification could not be written',
          { cause, triggerMethod: method }
        );
      }
      throw cause;
    });
  }

  handleStdoutData(chunk) {
    if (this._closed) return;
    try {
      this.decoder.push(chunk);
    } catch (error) {
      this.failProtocol(error);
    }
  }

  handleStdoutEnd() {
    if (this._closed) return;
    try {
      this.decoder.finish();
    } catch (error) {
      this.failProtocol(error);
      return;
    }
    if (!this._closed) {
      this.failConnection(
        'APP_SERVER_STDOUT_ENDED',
        'Codex App Server stdout ended',
        { details: this.processExit ?? {} }
      );
    }
  }

  handleStdoutClose() {
    if (this._closed) return;
    this.failConnection(
      'APP_SERVER_STDOUT_CLOSED',
      'Codex App Server stdout closed',
      { details: this.processExit ?? {} }
    );
  }

  handleStderrData(chunk) {
    if (this._closed || this.maxStderrBytes === 0) return;
    let bytes;
    try {
      bytes = this.stderrBuffer.append(chunk);
    } catch {
      return;
    }
    this.safeEmit('stderr', bytes);
  }

  getStderrTail() {
    return this.stderrBuffer.toString();
  }

  handleProcessClose(code, signal) {
    if (this._closed) return;
    this.processExit = { code, signal };
    this.failConnection(
      'APP_SERVER_PROCESS_EXITED',
      'Codex App Server process exited',
      { details: { exitCode: code, signal } }
    );
  }

  handleMessage(message) {
    if (this._closed) return;
    if (!this.epochIsCurrent()) {
      this.failConnection(
        'APP_SERVER_STALE_CONNECTION_EPOCH',
        'Codex App Server emitted a message through a stale connection epoch',
        { details: { inboundMessageRejected: true } }
      );
      return;
    }
    dispatchRpcMessage(message, {
      onProtocolError: (error) => this.failProtocol(error),
      onServerRequest: (request) => this.replyUnsupportedServerRequest(request),
      onNotification: (notification) => this.routeNotification(notification),
      onResponse: (response) => this.handleResponse(response)
    });
  }

  routeNotification(notification) {
    const notificationBytes = Buffer.byteLength(JSON.stringify(notification), 'utf8');
    if (notificationBytes > this.maxQueuedNotificationBytes - this.queuedNotificationBytes) {
      this.failConnection(
        'APP_SERVER_NOTIFICATION_QUEUE_BYTES_LIMIT',
        'Codex App Server notification queue exceeded its byte safety limit',
        {
          details: {
            maxQueuedNotificationBytes: this.maxQueuedNotificationBytes,
            queuedNotificationBytes: this.queuedNotificationBytes,
            notificationBytes
          }
        }
      );
      return;
    }
    this.queuedNotificationBytes += notificationBytes;
    this.notificationRouter.route(notification).catch((cause) => {
      if (!this._closed) {
        this.failConnection(
          'APP_SERVER_NOTIFICATION_DELIVERY_FAILED',
          'Codex App Server notification delivery failed safely',
          { cause }
        );
      }
    }).finally(() => {
      this.queuedNotificationBytes -= notificationBytes;
    });
  }

  replyUnsupportedServerRequest(message) {
    respondUnsupportedServerRequest(message, {
      writer: this.writer,
      onProtocolError: (error) => this.failProtocol(error),
      onObserved: (request) => this.safeEmit('serverRequest', request),
      onWriteFailure: (cause) => {
        if (!this._closed) {
          this.failConnection(
            'APP_SERVER_STDIN_ERROR',
            'Codex App Server unsupported-request response could not be written',
            { cause }
          );
        }
      }
    });
  }

  handleResponse(message) {
    settleRpcResponse(message, {
      pending: this.pending,
      epochIsCurrent: () => this.epochIsCurrent(),
      context: () => this.context(),
      runtimeGeneration: () => this._runtimeGeneration,
      connectionEpoch: this.connectionEpoch,
      onProtocolError: (error) => this.failProtocol(error)
    });
  }

  failProtocol(error) {
    if (this._closed) return;
    const protocolError = error instanceof CodexAppServerTransportError
      ? new CodexAppServerTransportError(error.code, error.message, {
        cause: error,
        runtimeGeneration: this._runtimeGeneration,
        connectionEpoch: this.connectionEpoch,
        requestId: error.requestId,
        outcomeUnknown: true,
        details: error.details
      })
      : createTransportError(
        'APP_SERVER_PROTOCOL_ERROR',
        'Codex App Server protocol failed closed',
        this.context(),
        { cause: error, outcomeUnknown: true }
      );
    if (this.onProtocolError) {
      try { this.onProtocolError(protocolError); } catch { /* diagnostics are isolated */ }
    }
    this.safeEmit('protocolError', protocolError);
    this.finalize({ eventError: protocolError, pendingBaseError: protocolError, terminate: true });
  }

  failConnection(code, message, options = {}) {
    if (this._closed) return;
    const baseError = createTransportError(code, message, this.context(), {
      cause: options.cause,
      method: options.triggerMethod,
      requestId: options.triggerRequestId,
      outcomeUnknown: true,
      details: options.details
    });
    this.finalize({ eventError: baseError, pendingBaseError: baseError, terminate: true });
  }

  rejectPending(baseError) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timeout);
      const error = pending.requestId === baseError.requestId && pending.method === baseError.method
        ? baseError
        : requestScopedTransportError(baseError, pending, this.context());
      pending.reject(error);
    }
    this.pending.clear();
  }

  finalize({ eventError, pendingBaseError, terminate }) {
    if (this._closed) return;
    this._closed = true;
    this.notificationForwarderActive = false;
    this.detachStreamListeners();
    this.rejectPending(pendingBaseError);
    const writeError = createTransportError(
      'APP_SERVER_CONNECTION_CLOSED',
      'Codex App Server connection is closed',
      this.context(),
      { cause: eventError ?? undefined, outcomeUnknown: true }
    );
    this.writer.close(writeError, { end: !terminate });
    try { this.removeNotificationForwarder?.(); } catch { /* already detached */ }
    for (const unsubscribe of [...this.notificationSubscriptions]) {
      try { unsubscribe(); } catch { /* router may already be closed */ }
    }
    this.notificationSubscriptions.clear();
    if (this.ownsNotificationRouter) this.notificationRouter.close();
    if (terminate && this.killOnClose && this.child && typeof this.child.kill === 'function') {
      try { this.child.kill(); } catch { /* process is already gone */ }
    }
    if (this.onClose) {
      try { this.onClose(eventError); } catch { /* lifecycle observers are isolated */ }
    }
    this.safeEmit('close', eventError);
  }

  close(reason = 'Codex App Server connection was closed by the client') {
    if (this._closed) return;
    const pendingBaseError = createTransportError(
      'APP_SERVER_CONNECTION_CLOSED',
      String(reason),
      this.context(),
      { outcomeUnknown: true }
    );
    this.finalize({ eventError: null, pendingBaseError, terminate: this.killOnClose });
  }
}

export const createJsonlRpcConnection = (options) => (
  new CodexAppServerJsonlRpcConnection(options)
);
