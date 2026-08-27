const isRecord = (value) => value !== null && typeof value === 'object'
  && !Array.isArray(value);

export const candidateIdentity = (candidate, codexHome = '') => candidate
  ? `${String(candidate.path).toLowerCase()}\0${candidate.version}\0${candidate.sha256}\0${String(codexHome).toLowerCase()}`
  : null;

export const candidateAttempts = (manifest) => manifest?.candidates ?? [];

export const hasRuntimeActivity = async (activityOracle) => {
  try {
    const value = await activityOracle();
    if (typeof value === 'boolean') return value;
    if (Number.isSafeInteger(value)) return value > 0;
    if (isRecord(value)) {
      return value.active === true || value.busy === true || value.hasActiveWork === true
        || Number(value.activeClaims ?? value.activeClaimCount ?? 0) > 0;
    }
    return true;
  } catch {
    return true;
  }
};

export const createLoginResult = ({
  started,
  alreadyConnected,
  loginInProgress,
  loginId = null,
  authUrl = null
}) => Object.freeze({ started, alreadyConnected, loginInProgress, loginId, authUrl });

export const normalizeChatGptLoginResponse = (value) => (
  isRecord(value)
    && Object.keys(value).sort().join('\0') === 'authUrl\0loginId\0type'
    && value.type === 'chatgpt'
    && typeof value.loginId === 'string' && value.loginId.length > 0 && value.loginId.length <= 256
    && !/[\u0000\r\n]/u.test(value.loginId)
    && typeof value.authUrl === 'string' && value.authUrl.length > 0 && value.authUrl.length <= 4096
    && value.authUrl === value.authUrl.trim() && !/[\u0000\r\n]/u.test(value.authUrl)
    ? Object.freeze({ loginId: value.loginId, authUrl: value.authUrl })
    : null
);

export const safeKill = (child) => {
  try { child?.kill?.('SIGTERM'); } catch { /* process already exited */ }
};
