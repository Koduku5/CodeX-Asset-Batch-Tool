export const APP_SERVER_STATES = Object.freeze(new Set([
  'unavailable',
  'starting',
  'login_required',
  'ready',
  'restarting',
  'runtime_switch_pending',
  'blocked'
]));

export const APP_SERVER_AUTHORIZATION = Object.freeze(new Set([
  'unknown',
  'login_required',
  'connected',
  'not_required'
]));

export const unavailableCapabilities = () => Object.freeze({
  imageGeneration: false,
  threadLifecycle: false,
  account: false,
  model: false
});

const normalizeCapabilities = (value) => Object.freeze({
  imageGeneration: value?.imageGeneration === true,
  threadLifecycle: value?.threadLifecycle === true,
  account: value?.account === true,
  model: value?.model === true
});

const normalizeCli = (value) => value === null || value === undefined
  ? null
  : Object.freeze({ path: value.path, version: value.version, sha256: value.sha256 });

export const createPublicAppServerStatus = ({
  state,
  authorization,
  now,
  message,
  runtimeGeneration = null,
  cli = null,
  codexHome = null,
  capabilities = unavailableCapabilities(),
  blockingCode = null
}) => {
  if (!APP_SERVER_STATES.has(state) || !APP_SERVER_AUTHORIZATION.has(authorization)
    || typeof now !== 'function' || typeof message !== 'string') {
    throw new TypeError('Invalid public App Server status');
  }
  return Object.freeze({
    version: 2,
    state,
    authorization,
    checkedAt: now().toISOString(),
    message,
    runtimeGeneration,
    cli: normalizeCli(cli),
    codexHome,
    capabilities: normalizeCapabilities(capabilities),
    blockingCode
  });
};

export const statusFromProbe = ({ probe, candidate, runtimeGeneration, now }) => (
  createPublicAppServerStatus({
    state: probe.state,
    authorization: probe.authorization,
    now,
    message: probe.message,
    runtimeGeneration,
    cli: candidate,
    codexHome: probe.codexHome,
    capabilities: probe.capabilities,
    blockingCode: probe.blockingCode
  })
);
