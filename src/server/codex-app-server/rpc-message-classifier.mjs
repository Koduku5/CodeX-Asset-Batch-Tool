import { createTransportError } from './errors.mjs';

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isRpcId = (value) => Number.isSafeInteger(value)
  || (typeof value === 'string' && value.length > 0 && value.length <= 256);

const malformed = () => {
  throw createTransportError(
    'APP_SERVER_MALFORMED_RPC_MESSAGE',
    'Codex App Server emitted a malformed RPC message'
  );
};

export const classifyRpcMessage = (message) => {
  if (Object.hasOwn(message, 'jsonrpc') && message.jsonrpc !== '2.0') {
    throw createTransportError(
      'APP_SERVER_INVALID_JSONRPC_VERSION',
      'Codex App Server message used an unsupported JSON-RPC version'
    );
  }
  const hasMethod = Object.hasOwn(message, 'method');
  const hasId = Object.hasOwn(message, 'id');
  const hasResult = Object.hasOwn(message, 'result');
  const hasError = Object.hasOwn(message, 'error');
  if (hasMethod) {
    if (typeof message.method !== 'string' || message.method.length === 0
      || (Object.hasOwn(message, 'params') && !isRecord(message.params))
      || hasResult || hasError) malformed();
    if (!hasId) return 'notification';
    if (!isRpcId(message.id)) malformed();
    return 'server-request';
  }
  if (!hasId || !isRpcId(message.id) || hasResult === hasError) malformed();
  if (hasError && !isRecord(message.error)) malformed();
  return 'response';
};

export const unsupportedServerRequestResponse = (message) => ({
  ...(message.jsonrpc === '2.0' ? { jsonrpc: '2.0' } : {}),
  id: message.id,
  error: { code: -32601, message: 'Client does not support server requests' }
});
