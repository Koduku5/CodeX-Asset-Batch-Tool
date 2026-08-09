import {
  environmentWithBundledCodex,
  resolveBundledCodexRuntime
} from './codex-local-runtime.mjs';

export const createCodexSdkOptions = ({
  runtime = null,
  resolveRuntime = resolveBundledCodexRuntime,
  environment = process.env
} = {}) => {
  const bundledRuntime = runtime ?? resolveRuntime();
  return {
    codexPathOverride: bundledRuntime.executablePath,
    env: environmentWithBundledCodex(environment, bundledRuntime),
    config: {
      suppress_unstable_features_warning: true,
      features: {
        respect_system_proxy: true
      }
    }
  };
};
