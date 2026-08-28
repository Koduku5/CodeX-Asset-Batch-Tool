import { spawn as nodeSpawn } from 'node:child_process';

import {
  APP_SERVER_BLOCKING_CODES,
  probeCodexAppServer,
  probeInitializedCodexAppServer
} from './codex-app-server/capability-probe.mjs';
import { createAccountIdentityHash } from './codex-app-server/account-identity.mjs';
import { createCodexAppServerClient } from './codex-app-server/client.mjs';
import { createJsonlRpcConnection } from './codex-app-server/jsonl-rpc-connection.mjs';
import { createManagerClientAdmission } from './codex-app-server/manager-admission.mjs';
import { createManagerLoginController } from './codex-app-server/manager-login.mjs';
import { createManagerOperationGate } from './codex-app-server/manager-operation-gate.mjs';
import { createPublicAppServerStatus, statusFromProbe } from './codex-app-server/manager-status.mjs';
import {
  candidateAttempts,
  candidateIdentity,
  hasRuntimeActivity,
  safeKill
} from './codex-app-server/manager-policy.mjs';
import { createPendingActivityPoller } from './codex-app-server/manager-pending-poll.mjs';
import { AppServerManagerError } from './codex-app-server/manager-errors.mjs';
import { createHandshakeFailureProbe, loadVerifiedRuntimeManifest, openAppServerCandidateSession } from './codex-app-server/manager-session.mjs';
import { createRuntimeGenerationStore } from './codex-app-server/runtime-generation-store.mjs';
import { CODEX_DESKTOP_DISCOVERY_ENV, decodeRuntimeCandidateManifest, verifyRuntimeCandidateManifest } from './codex-app-server/runtime-candidates.mjs';

const RESTART_DELAYS_MS = Object.freeze([1000, 2000, 5000, 10_000, 30_000]);
const SWITCH_PENDING_CODE = 'CODEX_RUNTIME_SWITCH_PENDING';

export { AppServerManagerError };

export const createCodexAppServerManager = ({
  softwareRoot = process.env.KA_DESKTOP_SOFTWARE_ROOT ?? process.cwd(),
  environment = process.env,
  candidateManifestBase64 = null,
  spawnImpl = nodeSpawn,
  createConnection = createJsonlRpcConnection,
  createClient = createCodexAppServerClient,
  decodeManifest = decodeRuntimeCandidateManifest,
  verifyManifest = verifyRuntimeCandidateManifest,
  probeServer = probeCodexAppServer,
  reprobeServer = probeInitializedCodexAppServer,
  generationStore = null,
  activityOracle = () => false,
  now = () => new Date(),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  restartDelaysMs = RESTART_DELAYS_MS,
  stabilityWindowMs = 30_000,
  pendingActivityPollMs = 1000,
  platform = process.platform,
  clientInfo = undefined
} = {}) => {
  if (typeof spawnImpl !== 'function' || typeof createConnection !== 'function'
    || typeof createClient !== 'function' || typeof decodeManifest !== 'function'
    || typeof verifyManifest !== 'function' || typeof probeServer !== 'function'
    || typeof reprobeServer !== 'function' || typeof activityOracle !== 'function'
    || typeof now !== 'function' || typeof setTimer !== 'function' || typeof clearTimer !== 'function'
    || !Array.isArray(restartDelaysMs) || restartDelaysMs.length !== 5
    || !Number.isSafeInteger(stabilityWindowMs) || stabilityWindowMs < 0
    || restartDelaysMs.some((value) => !Number.isSafeInteger(value) || value < 0)) {
    throw new TypeError('Codex App Server manager dependencies are invalid');
  }
  const identityStore = generationStore ?? createRuntimeGenerationStore({ softwareRoot, platform });
  if (!identityStore || typeof identityStore.resolve !== 'function') {
    throw new TypeError('Codex App Server manager requires a runtime generation store');
  }

  let manifestSource = candidateManifestBase64;
  let verifiedManifest = null;
  let pendingManifest = null;
  let currentSession = null;
  let inFlightSession = null;
  let restartContext = null;
  let restartTimer = null;
  let stabilityTimer = null;
  let restartAttempt = 0;
  let connectionEpoch = 0;
  let startPromise = null;
  let startedOnce = false;
  let closed = false;
  const lifecycleAbort = new AbortController();
  let publicStatus = createPublicAppServerStatus({
    state: 'unavailable',
    authorization: 'unknown',
    now,
    message: '未找到可用的 Codex Desktop',
    blockingCode: 'CODEX_DESKTOP_NOT_FOUND'
  });

  const setStatus = (value) => {
    publicStatus = value;
    return publicStatus;
  };

  const unavailable = (blockingCode, message, codexHome = null) => setStatus(
    createPublicAppServerStatus({
      state: 'unavailable', authorization: 'unknown', now, message, codexHome, blockingCode
    })
  );

  const lifecycleGate = createManagerOperationGate();
  const loginController = createManagerLoginController({
    getStatus: () => publicStatus,
    getSession: () => currentSession,
    isClosed: () => closed,
    onCompleted: () => start({ force: true })
  });
  const clientAdmission = createManagerClientAdmission({
    getStatus: () => publicStatus,
    getSession: () => currentSession,
    isManagerClosed: () => closed,
    onIdle: () => pendingManifest ? start({ force: true }) : undefined
  });
  const runtimeHasActivity = async () => (
    clientAdmission.hasActivity() || await hasRuntimeActivity(activityOracle)
  );

  const pendingPoller = createPendingActivityPoller({
    hasPending: () => pendingManifest !== null,
    isClosed: () => closed,
    isActive: runtimeHasActivity,
    onIdle: () => start({ force: true }),
    setTimer,
    clearTimer,
    intervalMs: pendingActivityPollMs
  });

  const disposeSession = (session, reason = 'Codex App Server session retired') => {
    if (!session) return;
    loginController.clear();
    if (stabilityTimer?.session === session) {
      clearTimer(stabilityTimer.handle);
      stabilityTimer = null;
    }
    session.intentional = true;
    if (session.notificationListener) {
      session.connection.off?.('notification', session.notificationListener);
    }
    try { session.connection.close(reason); } catch { safeKill(session.child); }
    safeKill(session.child);
    if (currentSession === session) currentSession = null;
    if (inFlightSession === session) inFlightSession = null;
  };

  const loadVerifiedManifest = (encoded = manifestSource) => loadVerifiedRuntimeManifest({
    encoded,
    environment,
    platform,
    decodeManifest,
    verifyManifest,
    signal: lifecycleAbort.signal
  });

  const bindIdentity = async (session, probe) => {
    if (probe.state === 'login_required') return null;
    const runtimeGeneration = await identityStore.resolve({
      cliSha256: session.candidate.sha256,
      codexHome: probe.codexHome,
      account: probe.account,
      capabilities: probe.providerCapabilities
    });
    session.client.bindRuntimeGeneration(runtimeGeneration);
    session.runtimeGeneration = runtimeGeneration;
    session.accountIdentityHash = probe.account === null
      ? null
      : createAccountIdentityHash(probe.account);
    return runtimeGeneration;
  };

  const refreshCurrentAuthentication = async () => {
    const session = currentSession;
    if (!session) return publicStatus;
    const probe = await reprobeServer({ client: session.client, codexHome: verifiedManifest.codexHome });
    if (closed || currentSession !== session) return publicStatus;
    let runtimeGeneration = session.runtimeGeneration;
    if (probe.state !== 'login_required' && probe.providerCapabilities !== null) {
      const resolved = await identityStore.resolve({
        cliSha256: session.candidate.sha256,
        codexHome: probe.codexHome,
        account: probe.account,
        capabilities: probe.providerCapabilities
      });
      if (runtimeGeneration !== null && runtimeGeneration !== resolved) {
        clientAdmission.block();
        if (await runtimeHasActivity()) {
          pendingManifest = verifiedManifest;
          pendingPoller.schedule();
          return setStatus(createPublicAppServerStatus({
            state: 'runtime_switch_pending',
            authorization: probe.authorization,
            now,
            message: 'Codex 账户或能力身份已变化，等待活动任务结束后切换',
            runtimeGeneration,
            cli: session.candidate,
            codexHome: probe.codexHome,
            capabilities: probe.capabilities,
            blockingCode: SWITCH_PENDING_CODE
          }));
        }
        disposeSession(session, 'Codex App Server identity changed');
        setStatus(createPublicAppServerStatus({
          state: 'starting',
          authorization: 'unknown',
          now,
          message: '正在按新的 Codex 身份重建 App Server 连接',
          codexHome: verifiedManifest.codexHome,
          blockingCode: null
        }));
        return connectManifest(verifiedManifest);
      }
      if (runtimeGeneration === null) {
        session.client.bindRuntimeGeneration(resolved);
        session.runtimeGeneration = resolved;
        runtimeGeneration = resolved;
      }
      session.accountIdentityHash = probe.account === null
        ? null
        : createAccountIdentityHash(probe.account);
    }
    session.probe = probe;
    if (probe.state !== 'login_required') loginController.clear();
    const status = setStatus(statusFromProbe({ probe, candidate: session.candidate, runtimeGeneration, now }));
    if (status.state === 'ready') clientAdmission.unblock();
    else clientAdmission.block();
    return status;
  };

  const scheduleRestart = () => {
    if (closed || restartTimer !== null) return;
    if (restartAttempt >= restartDelaysMs.length) {
      setStatus(createPublicAppServerStatus({
        state: 'blocked',
        authorization: publicStatus.authorization,
        now,
        message: 'Codex App Server 连续重启失败',
        runtimeGeneration: publicStatus.runtimeGeneration,
        cli: publicStatus.cli,
        codexHome: publicStatus.codexHome,
        capabilities: publicStatus.capabilities,
        blockingCode: APP_SERVER_BLOCKING_CODES.HANDSHAKE_FAILED
      }));
      return;
    }
    const delay = restartDelaysMs[restartAttempt];
    restartAttempt += 1;
    setStatus(createPublicAppServerStatus({
      state: 'restarting',
      authorization: publicStatus.authorization,
      now,
      message: 'Codex App Server 正在恢复连接',
      runtimeGeneration: publicStatus.runtimeGeneration,
      cli: publicStatus.cli,
      codexHome: publicStatus.codexHome,
      capabilities: publicStatus.capabilities,
      blockingCode: null
    }));
    restartTimer = setTimer(() => {
      restartTimer = null;
      void lifecycleGate.run(restartNow).catch(() => scheduleRestart());
    }, delay);
  };

  const onUnexpectedClose = (session) => {
    if (closed || session.intentional || currentSession !== session) return;
    if (stabilityTimer?.session === session) {
      clearTimer(stabilityTimer.handle);
      stabilityTimer = null;
    }
    currentSession = null;
    clientAdmission.block();
    loginController.clear();
    restartContext = Object.freeze({
      candidate: session.candidate,
      manifest: verifiedManifest
    });
    scheduleRestart();
  };

  const retainSession = (session, probe, runtimeGeneration) => {
    session.probe = probe;
    session.runtimeGeneration = runtimeGeneration;
    inFlightSession = null;
    session.connection.once?.('close', () => onUnexpectedClose(session));
    session.notificationListener = loginController.handleNotification;
    session.connection.on?.('notification', session.notificationListener);
    if (session.connection.closed === true) {
      throw new Error('App Server closed before the session could be retained');
    }
    currentSession = session;
    if (restartAttempt > 0) {
      const handle = setTimer(() => {
        if (currentSession === session && !closed) restartAttempt = 0;
        if (stabilityTimer?.session === session) stabilityTimer = null;
      }, stabilityWindowMs);
      stabilityTimer = { handle, session };
    }
    restartContext = null;
    const status = setStatus(statusFromProbe({ probe, candidate: session.candidate, runtimeGeneration, now }));
    if (status.state === 'ready') clientAdmission.unblock();
    else clientAdmission.block();
    return status;
  };

  const connectCandidate = async (candidate, manifest) => {
    connectionEpoch += 1;
    const epoch = connectionEpoch;
    const outcome = await openAppServerCandidateSession({
      candidate,
      manifest,
      environment,
      platform,
      connectionEpoch: epoch,
      isCurrentEpoch: (candidateEpoch) => !closed && candidateEpoch === connectionEpoch,
      spawnImpl,
      createConnection,
      createClient,
      clientInfo,
      probeServer,
      verifyManifest,
      signal: lifecycleAbort.signal,
      onSessionCreated: (session) => { inFlightSession = session; }
    });
    const session = outcome.session;
    if (!session) {
      inFlightSession = null;
      return { retained: false, probe: outcome.probe, candidate: outcome.candidate };
    }
    if (closed) {
      disposeSession(session, 'Codex App Server manager closed during handshake');
      return { retained: false, probe: outcome.probe, candidate: outcome.candidate };
    }
    if (outcome.probe.state === 'ready' || outcome.probe.state === 'login_required') {
      try {
        const runtimeGeneration = await bindIdentity(session, outcome.probe);
        if (session.connection.closed === true) throw new Error('App Server closed while binding identity');
        retainSession(session, outcome.probe, runtimeGeneration);
        return { retained: true, probe: outcome.probe, candidate: outcome.candidate };
      } catch (error) {
        disposeSession(session, 'Codex App Server identity binding failed');
        return {
          retained: false,
          probe: createHandshakeFailureProbe(manifest.codexHome, error),
          candidate: outcome.candidate
        };
      }
    } else {
      disposeSession(session, 'Codex App Server candidate failed capability probe');
    }
    return { retained: false, probe: outcome.probe, candidate: outcome.candidate };
  };

  const connectManifest = async (manifest) => {
    const attempts = candidateAttempts(manifest);
    let last = null;
    let imagegenUnavailable = null;
    for (const candidate of attempts) {
      const outcome = await connectCandidate(candidate, manifest);
      if (outcome.retained) return publicStatus;
      last = { candidate: outcome.candidate ?? candidate, probe: outcome.probe };
      if (outcome.probe.blockingCode === APP_SERVER_BLOCKING_CODES.IMAGEGEN_UNAVAILABLE) {
        imagegenUnavailable = last;
      }
      if (closed) return publicStatus;
    }
    const failed = imagegenUnavailable ?? last;
    if (!failed) {
      return unavailable(
        'CODEX_DESKTOP_NOT_FOUND',
        '未找到可用的 Codex Desktop',
        manifest.codexHome
      );
    }
    return setStatus(statusFromProbe({
      probe: failed.probe,
      candidate: failed.candidate,
      runtimeGeneration: null,
      now
    }));
  };

  const restartNow = async () => {
    if (closed || !restartContext) return;
    try {
      const outcome = await connectCandidate(restartContext.candidate, restartContext.manifest);
      if (outcome.retained) return;
    } catch {
      // The bounded restart policy below is the only retry path.
    }
    scheduleRestart();
  };

  const startInternal = async ({ force }) => {
    startedOnce = true;
    if (closed) throw new AppServerManagerError('APP_SERVER_MANAGER_CLOSED', 'Codex App Server manager 已关闭');
    if (pendingManifest) {
      clientAdmission.block();
      if (await runtimeHasActivity()) {
        pendingPoller.schedule();
        return publicStatus;
      }
      pendingPoller.cancel();
      const next = pendingManifest;
      pendingManifest = null;
      if (restartTimer !== null) {
        clearTimer(restartTimer);
        restartTimer = null;
      }
      restartContext = null;
      restartAttempt = 0;
      verifiedManifest = next;
      disposeSession(currentSession, 'Codex Desktop runtime switch');
    } else if (currentSession) {
      if (force) return refreshCurrentAuthentication();
      return publicStatus;
    }

    if (!verifiedManifest) {
      try {
        verifiedManifest = await loadVerifiedManifest();
      } catch (error) {
        const code = error?.code ?? 'CODEX_DESKTOP_DISCOVERY_INVALID';
        return unavailable(code, error?.message ?? 'Codex Desktop 运行时候选无效');
      }
    }
    setStatus(createPublicAppServerStatus({
      state: 'starting',
      authorization: 'unknown',
      now,
      message: '正在连接 Codex App Server',
      codexHome: verifiedManifest.codexHome,
      blockingCode: null
    }));
    clientAdmission.block();
    return connectManifest(verifiedManifest);
  };

  const start = ({ force = false } = {}) => {
    if (typeof force !== 'boolean') return Promise.reject(new TypeError('force must be boolean'));
    if (startPromise) return startPromise;
    startPromise = lifecycleGate.run(() => startInternal({ force }))
      .finally(() => { startPromise = null; });
    return startPromise;
  };

  const refreshCandidatesInternal = async (encoded) => {
    if (closed) throw new AppServerManagerError('APP_SERVER_MANAGER_CLOSED', 'Codex App Server manager 已关闭');
    let next;
    try {
      next = await loadVerifiedManifest(encoded);
    } catch (error) {
      throw new AppServerManagerError(
        error?.code ?? 'CODEX_DESKTOP_DISCOVERY_INVALID',
        error?.message ?? 'Codex Desktop 运行时候选无效',
        { cause: error, appServerStatus: publicStatus }
      );
    }
    manifestSource = encoded;
    if (!currentSession) {
      clientAdmission.block();
      if (restartTimer !== null) {
        clearTimer(restartTimer);
        restartTimer = null;
      }
      restartContext = null;
      restartAttempt = 0;
      pendingManifest = null;
      pendingPoller.cancel();
      verifiedManifest = next;
      return startInternal({ force: true });
    }
    const preferred = candidateAttempts(next)[0];
    if (candidateIdentity(preferred, next.codexHome)
      === candidateIdentity(currentSession.candidate, verifiedManifest.codexHome)) {
      verifiedManifest = next;
      pendingManifest = null;
      pendingPoller.cancel();
      return startInternal({ force: true });
    }
    clientAdmission.block();
    if (await runtimeHasActivity()) {
      pendingManifest = next;
      pendingPoller.schedule();
      return setStatus(createPublicAppServerStatus({
        state: 'runtime_switch_pending',
        authorization: publicStatus.authorization,
        now,
        message: '检测到新的 Codex Desktop 运行时，等待活动任务结束后切换',
        runtimeGeneration: publicStatus.runtimeGeneration,
        cli: publicStatus.cli,
        codexHome: publicStatus.codexHome,
        capabilities: publicStatus.capabilities,
        blockingCode: SWITCH_PENDING_CODE
      }));
    }
    pendingManifest = null;
    pendingPoller.cancel();
    restartContext = null;
    restartAttempt = 0;
    verifiedManifest = next;
    disposeSession(currentSession, 'Codex Desktop runtime replaced');
    return startInternal({ force: true });
  };
  const refreshCandidates = (encoded = environment[CODEX_DESKTOP_DISCOVERY_ENV]) => (
    lifecycleGate.run(() => refreshCandidatesInternal(encoded))
  );

  const getStatus = async ({ refresh = false } = {}) => {
    if (typeof refresh !== 'boolean') throw new TypeError('refresh must be boolean');
    if (!startedOnce || refresh) await start({ force: refresh });
    return publicStatus;
  };

  const withAccountScopedClientAdmission = (operation) => {
    if (typeof operation !== 'function') {
      return Promise.reject(new TypeError('account-scoped client admission operation must be a function'));
    }
    return clientAdmission.withClient((client, status) => {
      const accountIdentityHash = currentSession?.accountIdentityHash ?? null;
      if (accountIdentityHash === null) {
        throw new AppServerManagerError(
          'CODEX_ACCOUNT_IDENTITY_UNAVAILABLE',
          '无法证明当前 Codex 账户身份，不能领取账号级 ImageGen 容量',
          { appServerStatus: status }
        );
      }
      return operation(client, Object.freeze({
        runtimeGeneration: status.runtimeGeneration,
        accountIdentityHash,
        cliVersion: status.cli.version,
        cliSha256: status.cli.sha256,
        // Capacity admission and generated-image verification must use the
        // exact CODEX_HOME bound to this same live App Server session. Reading
        // it through a second status call would leave a runtime-switch race.
        codexHome: status.codexHome
      }));
    });
  };

  const close = async () => {
    if (closed) return;
    closed = true;
    lifecycleAbort.abort(new Error('Codex App Server manager closed'));
    clientAdmission.shutdown();
    if (restartTimer !== null) {
      clearTimer(restartTimer);
      restartTimer = null;
    }
    if (stabilityTimer !== null) {
      clearTimer(stabilityTimer.handle);
      stabilityTimer = null;
    }
    pendingPoller.cancel();
    disposeSession(inFlightSession, 'Codex App Server manager closed');
    disposeSession(currentSession, 'Codex App Server manager closed');
    await startPromise?.catch(() => {});
    await lifecycleGate.drain();
    await loginController.close();
    pendingManifest = null;
    restartContext = null;
  };

  return Object.freeze({
    start,
    getStatus,
    startLogin: loginController.startLogin,
    refreshCandidates,
    close,
    withClientAdmission: clientAdmission.withClient,
    withAccountScopedClientAdmission
  });
};
