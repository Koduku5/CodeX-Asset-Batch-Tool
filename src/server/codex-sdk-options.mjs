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

// Internal structured-output tasks receive all input from their caller.
export const closedJsonCodexOptions = (base = createCodexSdkOptions()) => ({
  ...base,
  config: {
    suppress_unstable_features_warning: true,
    ...base.config,
    project_doc_max_bytes: 0,
    skills: { include_instructions: false, bundled: { enabled: false } },
    features: {
      respect_system_proxy: true,
      ...base.config?.features,
      shell_tool: false, unified_exec: false, apps: false, plugins: false,
      multi_agent: false, image_generation: false, view_image: false,
      browser_use: false, computer_use: false, in_app_browser: false,
      goals: false, sleep_tool: false, skill_search: false,
      workspace_dependencies: false, hooks: false,
      code_mode: false, code_mode_host: false,
      skip_host_skill_discovery: true, unbounded_connection_retries: false
    }
  },
  configOverrides: [...(base.configOverrides ?? []), 'mcp_servers={}']
});
