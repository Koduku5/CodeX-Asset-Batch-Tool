import { posix, win32 } from 'node:path';

const INITIALIZE_KEYS = Object.freeze(['codexHome', 'platformFamily', 'platformOs', 'userAgent']);
const MODEL_KEYS = Object.freeze(['data', 'nextCursor']);
const PROVIDER_CAPABILITY_KEYS = Object.freeze(['imageGeneration', 'namespaceTools', 'webSearch']);

export const APP_SERVER_BLOCKING_CODES = Object.freeze({
  LOGIN_REQUIRED: 'CODEX_LOGIN_REQUIRED',
  IMAGEGEN_UNAVAILABLE: 'CODEX_IMAGEGEN_UNAVAILABLE',
  HANDSHAKE_FAILED: 'CODEX_APP_SERVER_HANDSHAKE_FAILED'
});

const isRecord = (value) => value !== null && typeof value === 'object'
  && !Array.isArray(value);

const exactKeys = (value, expected) => (
  isRecord(value)
  && Object.keys(value).sort().join('\0') === [...expected].sort().join('\0')
);

const pathApiFor = (platform) => platform === 'win32' ? win32 : posix;
const samePath = (left, right, platform) => {
  const pathApi = pathApiFor(platform);
  const normalizedLeft = pathApi.resolve(left);
  const normalizedRight = pathApi.resolve(right);
  return platform === 'win32'
    ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
    : normalizedLeft === normalizedRight;
};

const unavailableCapabilities = () => Object.freeze({
  imageGeneration: false,
  threadLifecycle: false,
  account: false,
  model: false
});

const result = ({
  state,
  authorization,
  message,
  blockingCode,
  codexHome = null,
  capabilities = unavailableCapabilities(),
  providerCapabilities = null,
  account = null,
  modelCount = 0,
  error = null
}) => Object.freeze({
  state,
  authorization,
  message,
  blockingCode,
  codexHome,
  capabilities,
  providerCapabilities,
  account,
  modelCount,
  error
});

const assertInitializeResponse = (value, expectedCodexHome, platform) => {
  if (!exactKeys(value, INITIALIZE_KEYS)
    || typeof value.userAgent !== 'string' || value.userAgent.length === 0
    || typeof value.codexHome !== 'string' || value.codexHome.length === 0
    || typeof value.platformFamily !== 'string' || value.platformFamily.length === 0
    || typeof value.platformOs !== 'string' || value.platformOs.length === 0) {
    throw new TypeError('initialize response does not match the App Server v2 contract');
  }
  if (!samePath(value.codexHome, expectedCodexHome, platform)) {
    throw new TypeError('App Server CODEX_HOME does not match the configured runtime directory');
  }
};

const assertAccountResponse = (value) => {
  const keys = isRecord(value) ? Object.keys(value).sort() : [];
  const allowedKeys = keys.length === 1 && keys[0] === 'requiresOpenaiAuth'
    || keys.length === 2 && keys[0] === 'account' && keys[1] === 'requiresOpenaiAuth';
  if (!allowedKeys || typeof value.requiresOpenaiAuth !== 'boolean'
    || (value.account !== undefined && value.account !== null && !isRecord(value.account))) {
    throw new TypeError('account/read response does not match the App Server v2 contract');
  }
};

const assertModelResponse = (value) => {
  if (!exactKeys(value, MODEL_KEYS) || !Array.isArray(value.data)
    || (value.nextCursor !== null && typeof value.nextCursor !== 'string')) {
    throw new TypeError('model/list response does not match the App Server v2 contract');
  }
};

const assertProviderCapabilities = (value) => {
  if (!exactKeys(value, PROVIDER_CAPABILITY_KEYS)
    || PROVIDER_CAPABILITY_KEYS.some((key) => typeof value[key] !== 'boolean')) {
    throw new TypeError('modelProvider/capabilities/read response does not match the App Server v2 contract');
  }
};

const loginRequiredResult = (codexHome, error = null) => result({
  state: 'login_required',
  authorization: 'login_required',
  message: '需要连接 Codex ChatGPT 账户',
  blockingCode: APP_SERVER_BLOCKING_CODES.LOGIN_REQUIRED,
  codexHome,
  capabilities: Object.freeze({
    imageGeneration: false,
    threadLifecycle: true,
    account: true,
    model: false
  }),
  error
});

export const probeInitializedCodexAppServer = async ({ client, codexHome }) => {
  try {
    // Keep this order aligned with the supported protocol handshake contract.
    let accountResponse;
    try {
      accountResponse = await client.readAccount(true);
    } catch (error) {
      if (error?.code === 'APP_SERVER_RPC_ERROR'
        && error?.method === 'account/read'
        && error?.outcomeUnknown === false) return loginRequiredResult(codexHome, error);
      throw error;
    }
    assertAccountResponse(accountResponse);
    const account = accountResponse.account ?? null;
    if (accountResponse.requiresOpenaiAuth && account === null) {
      return loginRequiredResult(codexHome);
    }
    const modelsResponse = await client.listModels();
    assertModelResponse(modelsResponse);
    const providerCapabilities = await client.readModelProviderCapabilities();
    assertProviderCapabilities(providerCapabilities);
    const capabilities = Object.freeze({
      imageGeneration: providerCapabilities.imageGeneration,
      threadLifecycle: true,
      account: true,
      model: true
    });
    const authorization = account === null ? 'not_required' : 'connected';
    if (!providerCapabilities.imageGeneration) {
      return result({
        state: 'blocked',
        authorization,
        message: '当前 Codex App Server 不支持 ImageGen',
        blockingCode: APP_SERVER_BLOCKING_CODES.IMAGEGEN_UNAVAILABLE,
        codexHome,
        capabilities,
        providerCapabilities: Object.freeze({ ...providerCapabilities }),
        account,
        modelCount: modelsResponse.data.length
      });
    }
    return result({
      state: 'ready',
      authorization,
      message: 'Codex App Server 已就绪',
      blockingCode: null,
      codexHome,
      capabilities,
      providerCapabilities: Object.freeze({ ...providerCapabilities }),
      account,
      modelCount: modelsResponse.data.length
    });
  } catch (error) {
    return result({
      state: 'blocked',
      authorization: 'unknown',
      message: 'Codex App Server 握手失败',
      blockingCode: APP_SERVER_BLOCKING_CODES.HANDSHAKE_FAILED,
      codexHome,
      error
    });
  }
};

export const probeCodexAppServer = async ({
  client,
  expectedCodexHome,
  platform = process.platform
} = {}) => {
  if (!client || typeof client.initialize !== 'function'
    || typeof expectedCodexHome !== 'string' || expectedCodexHome.length === 0) {
    throw new TypeError('Codex App Server probe dependencies are invalid');
  }
  try {
    const initializeResponse = await client.initialize();
    assertInitializeResponse(initializeResponse, expectedCodexHome, platform);
  } catch (error) {
    return result({
      state: 'blocked',
      authorization: 'unknown',
      message: 'Codex App Server 握手失败',
      blockingCode: APP_SERVER_BLOCKING_CODES.HANDSHAKE_FAILED,
      codexHome: expectedCodexHome,
      error
    });
  }
  return probeInitializedCodexAppServer({ client, codexHome: expectedCodexHome });
};
