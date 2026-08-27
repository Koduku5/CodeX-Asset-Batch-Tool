import { AppServerManagerError } from './manager-errors.mjs';
import { createLoginResult, normalizeChatGptLoginResponse } from './manager-policy.mjs';

export const createManagerLoginController = ({
  getStatus,
  getSession,
  isClosed,
  onCompleted
}) => {
  if ([getStatus, getSession, isClosed, onCompleted].some((value) => typeof value !== 'function')) {
    throw new TypeError('manager login controller dependencies are invalid');
  }
  let attempt = null;
  let startPromise = null;

  const startInternal = async () => {
    if (isClosed()) throw new AppServerManagerError('APP_SERVER_MANAGER_CLOSED', 'Codex App Server manager 已关闭');
    const status = getStatus();
    if (status.state === 'ready') {
      return createLoginResult({ started: false, alreadyConnected: true, loginInProgress: false });
    }
    const session = getSession();
    if (attempt && attempt.session !== session) attempt = null;
    if (attempt) {
      return createLoginResult({
        started: false, alreadyConnected: false, loginInProgress: true,
        loginId: attempt.loginId, authUrl: attempt.authUrl
      });
    }
    if (status.state !== 'login_required' || !session) {
      throw new AppServerManagerError(
        status.blockingCode ?? 'CODEX_APP_SERVER_NOT_READY',
        status.message,
        { appServerStatus: status }
      );
    }
    let response;
    try {
      response = await session.client.startChatGptLogin();
    } catch (error) {
      throw new AppServerManagerError(
        'CODEX_LOGIN_START_FAILED',
        '无法启动 Codex ChatGPT 登录',
        { cause: error, appServerStatus: status }
      );
    }
    const normalized = normalizeChatGptLoginResponse(response);
    if (!normalized) {
      throw new AppServerManagerError(
        'CODEX_LOGIN_RESPONSE_INVALID',
        'Codex App Server 返回了无效的登录响应',
        { appServerStatus: status }
      );
    }
    attempt = Object.freeze({ ...normalized, session });
    return createLoginResult({
      started: true, alreadyConnected: false, loginInProgress: true,
      loginId: normalized.loginId, authUrl: normalized.authUrl
    });
  };

  const startLogin = () => {
    if (startPromise) return startPromise;
    startPromise = startInternal().finally(() => { startPromise = null; });
    return startPromise;
  };
  const handleNotification = (notification) => {
    if (notification?.method !== 'account/login/completed' || !attempt
      || notification.params?.loginId !== attempt.loginId) return;
    if (notification.params?.success === true) {
      queueMicrotask(() => { void Promise.resolve().then(onCompleted).catch(() => {}); });
    }
    else attempt = null;
  };
  const clear = () => { attempt = null; };
  const close = async () => {
    await startPromise?.catch(() => {});
    clear();
  };
  return Object.freeze({ startLogin, handleNotification, clear, close });
};
