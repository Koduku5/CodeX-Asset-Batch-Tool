import {
  environmentWithBundledCodex,
  resolveBundledCodexRuntime
} from './codex-local-runtime.mjs';
import { assertCodexModelsCacheCompatible } from './codex-model-cache-compatibility.mjs';

export const createCodexSdkOptions = ({
  runtime = null,
  resolveRuntime = resolveBundledCodexRuntime,
  environment = process.env,
  assertCacheCompatible = assertCodexModelsCacheCompatible
} = {}) => {
  const bundledRuntime = runtime ?? resolveRuntime();
  assertCacheCompatible({
    bundledVersion: bundledRuntime.version,
    environment
  });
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
