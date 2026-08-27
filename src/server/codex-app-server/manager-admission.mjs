import { AppServerManagerError } from './manager-errors.mjs';

export const createManagerClientAdmission = ({
  getStatus,
  getSession,
  isManagerClosed,
  onIdle
}) => {
  if ([getStatus, getSession, isManagerClosed, onIdle]
    .some((value) => typeof value !== 'function')) {
    throw new TypeError('manager client admission dependencies are invalid');
  }
  let accepting = false;
  let permanentlyClosed = false;
  let active = 0;

  const block = () => { accepting = false; };
  const unblock = () => {
    if (!permanentlyClosed && !isManagerClosed()) accepting = true;
  };
  const shutdown = () => {
    permanentlyClosed = true;
    accepting = false;
  };
  const hasActivity = () => active > 0;

  const withClient = async (operation) => {
    if (typeof operation !== 'function') throw new TypeError('client admission operation must be a function');
    const status = getStatus();
    const session = getSession();
    if (permanentlyClosed || isManagerClosed()) {
      throw new AppServerManagerError(
        'APP_SERVER_MANAGER_CLOSED',
        'Codex App Server manager 已关闭',
        { appServerStatus: status }
      );
    }
    if (!accepting || status.state !== 'ready' || !session) {
      throw new AppServerManagerError(
        status.blockingCode ?? 'CODEX_RUNTIME_ADMISSION_CLOSED',
        'Codex App Server 正在切换或尚未就绪，不能领取新的运行时操作',
        { appServerStatus: status }
      );
    }
    active += 1;
    try {
      if (!accepting || getSession() !== session || getStatus().runtimeGeneration !== status.runtimeGeneration) {
        throw new AppServerManagerError(
          'CODEX_RUNTIME_ADMISSION_CHANGED',
          'Codex App Server 运行时身份在准入期间发生变化',
          { appServerStatus: getStatus() }
        );
      }
      return await operation(session.client, status);
    } finally {
      active -= 1;
      if (active === 0 && !permanentlyClosed) {
        queueMicrotask(() => { void Promise.resolve().then(onIdle).catch(() => {}); });
      }
    }
  };

  return Object.freeze({ block, unblock, shutdown, hasActivity, withClient });
};
