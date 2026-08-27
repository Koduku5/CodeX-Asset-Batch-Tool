import { CodexAppServerRpcError, createTransportError } from './errors.mjs';
import {
  classifyRpcMessage,
  unsupportedServerRequestResponse
} from './rpc-message-classifier.mjs';

export const dispatchRpcMessage = (message, handlers) => {
  let type;
  try {
    type = classifyRpcMessage(message);
  } catch (error) {
    handlers.onProtocolError(error);
    return;
  }
  if (type === 'server-request') {
    handlers.onServerRequest(message);
    return;
  }
  if (type === 'notification') {
    handlers.onNotification({ ...message });
    return;
  }
  handlers.onResponse(message);
};
export const respondUnsupportedServerRequest = (message, handlers) => {
  let writePromise;
  try {
    writePromise = handlers.writer.writeMessage(unsupportedServerRequestResponse(message));
  } catch (error) {
    handlers.onProtocolError(error);
    return;
  }
  handlers.onObserved({ id: message.id, method: message.method });
  writePromise.catch(handlers.onWriteFailure);
};

export const settleRpcResponse = (message, session) => {
  if (!session.epochIsCurrent()) {
    session.onProtocolError(createTransportError(
      'APP_SERVER_STALE_CONNECTION_EPOCH',
      'A response arrived for a stale Codex App Server connection epoch',
      session.context(),
      { outcomeUnknown: true }
    ));
    return;
  }
  const pending = session.pending.get(message.id);
  if (!pending) {
    session.onProtocolError(createTransportError(
      'APP_SERVER_UNKNOWN_RESPONSE_ID',
      'Codex App Server returned an unknown or duplicate response identifier',
      session.context(),
      { requestId: message.id, outcomeUnknown: true }
    ));
    return;
  }
  session.pending.delete(message.id);
  clearTimeout(pending.timeout);
  if (Object.hasOwn(message, 'error')) {
    const remoteMessage = typeof message.error.message === 'string'
      ? message.error.message
      : 'Codex App Server returned an RPC error';
    pending.reject(new CodexAppServerRpcError(remoteMessage, {
      method: pending.method,
      requestId: pending.requestId,
      runtimeGeneration: session.runtimeGeneration(),
      connectionEpoch: session.connectionEpoch,
      rpcError: message.error
    }));
    return;
  }
  pending.resolve(message.result);
};
