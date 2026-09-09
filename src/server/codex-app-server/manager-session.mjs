import { APP_SERVER_BLOCKING_CODES } from './capability-probe.mjs';
import { AppServerManagerError } from './manager-errors.mjs';
import { unavailableCapabilities } from './manager-status.mjs';
import { safeKill } from './manager-policy.mjs';
import { createCodexChildEnvironment } from './runtime-candidates.mjs';

const retireUnmanagedSession = (session, child) => {
  if (session) {
    session.intentional = true;
    try { session.connection.close('Codex App Server candidate handshake failed'); } catch { /* killed below */ }
  }
  safeKill(session?.child ?? child);
};

export const createHandshakeFailureProbe = (codexHome, error) => Object.freeze({
  state: 'blocked',
  authorization: 'unknown',
  message: 'Codex App Server 握手失败',
  blockingCode: APP_SERVER_BLOCKING_CODES.HANDSHAKE_FAILED,
  codexHome,
  capabilities: unavailableCapabilities(),
  providerCapabilities: null,
  account: null,
  error
});

export const openAppServerCandidateSession = async ({
  candidate,
  manifest,
  environment,
  platform,
  connectionEpoch,
  isCurrentEpoch,
  spawnImpl,
  createConnection,
  createClient,
  clientInfo,
  probeServer,
  verifyManifest,
  signal,
  onSessionCreated
}) => {
  let child;
  let session;
  try {
    const refreshed = await verifyManifest({
      version: 1,
      allowedRoot: manifest.allowedRoot,
      codexHome: manifest.codexHome,
      candidates: [candidate]
    }, { environment, platform, signal });
    signal?.throwIfAborted();
    if (!Array.isArray(refreshed.candidates) || refreshed.candidates.length !== 1) {
      throw new Error('candidate changed before App Server spawn');
    }
    const verifiedCandidate = refreshed.candidates[0];
    child = spawnImpl(verifiedCandidate.path, ['app-server', '--listen', 'stdio://'], {
      env: createCodexChildEnvironment(environment, refreshed.codexHome),
      shell: false,
      windowsHide: true,
      detached: false,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    if (!child || typeof child.kill !== 'function') throw new Error('spawn returned no child process');
    const connection = createConnection({
      child,
      runtimeGeneration: null,
      connectionEpoch,
      isCurrentEpoch
    });
    const client = createClient({ connection, clientInfo, experimentalApi: true });
    session = {
      candidate: verifiedCandidate,
      child,
      connection,
      client,
      runtimeGeneration: null,
      probe: null,
      intentional: false,
      notificationListener: null
    };
    onSessionCreated(session);
    const probe = await probeServer({
      client,
      expectedCodexHome: refreshed.codexHome,
      platform
    });
    if (connection.closed === true) throw new Error('App Server closed during capability probe');
    return Object.freeze({ session, probe, candidate: verifiedCandidate });
  } catch (error) {
    retireUnmanagedSession(session, child);
    return Object.freeze({
      session: null,
      candidate,
      probe: createHandshakeFailureProbe(manifest.codexHome, error)
    });
  }
};

export const loadVerifiedRuntimeManifest = async ({
  encoded,
  environment,
  platform,
  decodeManifest,
  verifyManifest,
  signal
}) => {
  if (typeof encoded !== 'string' || encoded.length === 0) {
    throw new AppServerManagerError('CODEX_DESKTOP_NOT_FOUND', '未找到 Codex Desktop 运行时候选');
  }
  const decoded = decodeManifest(encoded, { environment, platform });
  const verified = await verifyManifest(decoded, { environment, platform, signal });
  signal?.throwIfAborted();
  if (!Array.isArray(verified.candidates)) throw new TypeError('verified candidates must be an array');
  // Discovery identifies the Desktop executable, not the asset runtime home.
  // Every refresh must retain isolation as well as verify newly discovered binaries.
  if (environment.KA_DESKTOP_CODEX_HOME) return verifyManifest({
    version: verified.version, allowedRoot: verified.allowedRoot,
    candidates: verified.candidates, codexHome: environment.KA_DESKTOP_CODEX_HOME
  }, { environment, platform, signal });
  return verified;
};
