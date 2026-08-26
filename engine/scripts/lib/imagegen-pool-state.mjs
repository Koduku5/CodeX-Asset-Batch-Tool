import path from "node:path";

import { isObject, readJsonFile, writeJsonAtomic } from "./pipeline_runtime.mjs";

export const IMAGEGEN_POOL_STATE_VERSION = 1;
export const IMAGEGEN_POOL_STATE_FILENAME = "pool-state.v1.json";
export const IMAGEGEN_POOL_RECOVERY_SUCCESSES = 3;

const THROTTLE_ERROR_CODES = new Set([
  "RATE_LIMIT",
  "RATE_LIMITED",
  "SERVICE_BUSY",
  "TOO_MANY_REQUESTS",
  "IMAGEGEN_RATE_LIMIT",
  "IMAGEGEN_RATE_LIMITED",
  "IMAGEGEN_SERVICE_BUSY",
  "IMAGEGEN_TOO_MANY_REQUESTS",
]);

const validConcurrency = (value) => Number.isInteger(value) && value >= 1 && value <= 4;

export const imagegenPoolStatePath = (poolRoot) => (
  path.join(poolRoot, IMAGEGEN_POOL_STATE_FILENAME)
);

export const isImagegenThrottleError = (errorCode) => (
  THROTTLE_ERROR_CODES.has(typeof errorCode === "string" ? errorCode.trim().toUpperCase() : "")
);

export const normalizeImagegenPoolState = (
  value,
  configuredConcurrency,
  { preserveEffectiveOnIncrease = false } = {},
) => {
  if (!validConcurrency(configuredConcurrency)) {
    throw new TypeError("ImageGen 池配置并发必须是 1–4 的整数");
  }
  if (value === null || value === undefined) {
    return {
      version: IMAGEGEN_POOL_STATE_VERSION,
      configuredConcurrency,
      effectiveConcurrency: configuredConcurrency,
      successStreak: 0,
      throttledAt: "",
      updatedAt: new Date().toISOString(),
    };
  }
  if (
    !isObject(value)
    || value.version !== IMAGEGEN_POOL_STATE_VERSION
    || !validConcurrency(value.configuredConcurrency)
    || !validConcurrency(value.effectiveConcurrency)
    || value.effectiveConcurrency > value.configuredConcurrency
    || !Number.isSafeInteger(value.successStreak)
    || value.successStreak < 0
    || typeof value.throttledAt !== "string"
    || (value.throttledAt && !Number.isFinite(Date.parse(value.throttledAt)))
    || typeof value.updatedAt !== "string"
    || !Number.isFinite(Date.parse(value.updatedAt))
  ) {
    throw new Error("ImageGen 池有效并发状态无效");
  }
  const followedConfiguredMaximum = value.effectiveConcurrency === value.configuredConcurrency;
  const configurationIncreased = configuredConcurrency > value.configuredConcurrency;
  const effectiveConcurrency = followedConfiguredMaximum
    && !(preserveEffectiveOnIncrease && configurationIncreased)
    ? configuredConcurrency
    : Math.min(value.effectiveConcurrency, configuredConcurrency);
  return {
    ...value,
    configuredConcurrency,
    effectiveConcurrency,
    successStreak: effectiveConcurrency === configuredConcurrency ? 0 : value.successStreak,
  };
};

export const readImagegenPoolState = async (statePath, configuredConcurrency, options = undefined) => {
  const stored = await readJsonFile(statePath, {
    fallback: null,
    label: "ImageGen 池有效并发状态",
    retries: 2,
  });
  return normalizeImagegenPoolState(stored, configuredConcurrency, options);
};

export const reconcileImagegenPoolState = async (statePath, configuredConcurrency, options = undefined) => {
  const stored = await readJsonFile(statePath, {
    fallback: null,
    label: "ImageGen 池有效并发状态",
  });
  const state = normalizeImagegenPoolState(stored, configuredConcurrency, options);
  if (
    stored === null
    || stored.configuredConcurrency !== state.configuredConcurrency
    || stored.effectiveConcurrency !== state.effectiveConcurrency
    || stored.successStreak !== state.successStreak
  ) {
    state.updatedAt = new Date().toISOString();
    await writeJsonAtomic(statePath, state);
  }
  return state;
};

export const recordImagegenPoolSuccess = async (statePath, configuredConcurrency, options = undefined) => {
  const state = await readImagegenPoolState(statePath, configuredConcurrency, options);
  if (state.effectiveConcurrency >= state.configuredConcurrency) return state;
  const successStreak = state.successStreak + 1;
  const shouldRecover = successStreak >= IMAGEGEN_POOL_RECOVERY_SUCCESSES;
  const next = {
    ...state,
    effectiveConcurrency: shouldRecover
      ? Math.min(state.configuredConcurrency, state.effectiveConcurrency + 1)
      : state.effectiveConcurrency,
    successStreak: shouldRecover ? 0 : successStreak,
    updatedAt: new Date().toISOString(),
  };
  await writeJsonAtomic(statePath, next);
  return next;
};

export const recordImagegenPoolFailure = async (
  statePath,
  configuredConcurrency,
  errorCode,
  options = undefined,
) => {
  const state = await readImagegenPoolState(statePath, configuredConcurrency, options);
  if (!isImagegenThrottleError(errorCode)) return state;
  const now = new Date().toISOString();
  const next = {
    ...state,
    // Each lane sheds one slot at a time.  This avoids turning a transient
    // throttle on a four-slot lane into an abrupt 50% capacity loss while
    // preserving the existing stable-success ramp back to the configured max.
    effectiveConcurrency: Math.max(1, state.effectiveConcurrency - 1),
    successStreak: 0,
    throttledAt: now,
    updatedAt: now,
  };
  await writeJsonAtomic(statePath, next);
  return next;
};

export const imagegenPoolAdmission = ({ state, slot, activeCount }) => {
  const admitted = slot <= state.effectiveConcurrency && activeCount < state.effectiveConcurrency;
  if (admitted) return null;
  if (state.effectiveConcurrency === state.configuredConcurrency) {
    return { done: true, busy: true };
  }
  return {
    done: true,
    busy: true,
    throttled: true,
    effectiveConcurrency: state.effectiveConcurrency,
    configuredConcurrency: state.configuredConcurrency,
  };
};
