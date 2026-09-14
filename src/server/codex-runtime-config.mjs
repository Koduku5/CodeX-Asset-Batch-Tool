import { lstat, mkdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

import { writeJsonFileAtomic } from './storage/atomic-json-file.mjs';

const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/u;
const REASONING_EFFORTS = Object.freeze(['minimal', 'low', 'medium', 'high', 'xhigh']);
const REASONING_EFFORT_SET = new Set(REASONING_EFFORTS);
const SETTINGS_VERSION = 2;
export const DEFAULT_ANALYSIS_CONCURRENCY = 3;
const MAX_SETTINGS_BYTES = 4096;

export const CODEX_MODEL_CHOICES = Object.freeze(['gpt-6-astra', 'gpt-5.6-sol', 'gpt-5.6-terra']);
export const CODEX_REASONING_EFFORT_CHOICES = REASONING_EFFORTS;
export const CODEX_ANALYSIS_CONCURRENCY_RANGE = Object.freeze({ minimum: 1, maximum: 12 });

export class CodexRuntimeConfigError extends Error {
  constructor(code, message, { status = 400, cause = null } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'CodexRuntimeConfigError';
    this.code = code;
    this.status = status;
  }
}

const configError = (code, message, options) => new CodexRuntimeConfigError(code, message, options);

const topLevelTomlString = (content, key, validator) => {
  const pattern = new RegExp(`^\\s*${key}\\s*=\\s*["']([^"']+)["']\\s*(?:#.*)?$`, 'u');
  for (const line of String(content).split(/\r?\n/gu)) {
    if (/^\s*\[/u.test(line)) break;
    const match = line.match(pattern);
    const value = match?.[1]?.trim();
    if (value && validator(value)) return value;
  }
  return null;
};

const validModel = (value) => typeof value === 'string' && MODEL_NAME.test(value);
const validReasoningEffort = (value) => typeof value === 'string' && REASONING_EFFORT_SET.has(value);
const validAnalysisConcurrency = (value) => Number.isInteger(value)
  && value >= CODEX_ANALYSIS_CONCURRENCY_RANGE.minimum
  && value <= CODEX_ANALYSIS_CONCURRENCY_RANGE.maximum;

export const normalizeCodexRuntimeSelection = (value, { nullable = false } = {}) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw configError('INVALID_CODEX_RUNTIME_CONFIG', 'Codex 模型配置必须是对象');
  }
  const allowed = ['model', 'reasoningEffort', 'analysisConcurrency'];
  if (Object.keys(value).some((key) => !allowed.includes(key))) {
    throw configError('INVALID_CODEX_RUNTIME_CONFIG', 'Codex 模型配置包含不允许的字段');
  }
  const model = value.model === null && nullable ? null : value.model;
  const reasoningEffort = value.reasoningEffort === null && nullable ? null : value.reasoningEffort;
  const analysisConcurrency = value.analysisConcurrency ?? DEFAULT_ANALYSIS_CONCURRENCY;
  if ((model !== null && !validModel(model)) || (reasoningEffort !== null && !validReasoningEffort(reasoningEffort))) {
    throw configError('INVALID_CODEX_RUNTIME_CONFIG', 'Codex 模型或思考等级无效');
  }
  if (!nullable && (model === null || reasoningEffort === null)) {
    throw configError('INVALID_CODEX_RUNTIME_CONFIG', '请选择模型和思考等级');
  }
  if (model === 'gpt-6-astra' && reasoningEffort === 'minimal') {
    throw configError('INVALID_CODEX_RUNTIME_CONFIG', 'gpt-6-astra 不支持 minimal 思考等级，请选择 low 或更高等级后重试。');
  }
  if (!validAnalysisConcurrency(analysisConcurrency)) {
    throw configError('INVALID_CODEX_RUNTIME_CONFIG', '并发会话数必须是 1–12 的整数');
  }
  return Object.freeze({ model, reasoningEffort, analysisConcurrency });
};

const publicConfig = ({ model, reasoningEffort, analysisConcurrency = DEFAULT_ANALYSIS_CONCURRENCY, source }) => Object.freeze({
  model,
  reasoningEffort,
  analysisConcurrency,
  modelLabel: model ?? 'Codex 默认',
  reasoningEffortLabel: reasoningEffort ?? 'Codex 默认',
  source
});

export const codexThreadRuntimeOptions = (value) => {
  const selected = normalizeCodexRuntimeSelection({
    model: value?.model ?? null,
    reasoningEffort: value?.reasoningEffort ?? null,
    analysisConcurrency: value?.analysisConcurrency ?? DEFAULT_ANALYSIS_CONCURRENCY
  }, { nullable: true });
  return Object.freeze({
    ...(selected.model ? { model: selected.model } : {}),
    ...(selected.reasoningEffort ? { modelReasoningEffort: selected.reasoningEffort } : {})
  });
};

export const readCodexRuntimeConfig = async ({
  environment = process.env,
  homeDirectory = homedir(),
  readConfig = (filename) => readFile(filename, 'utf8')
} = {}) => {
  const configuredHome = typeof environment.CODEX_HOME === 'string' && environment.CODEX_HOME.trim()
    ? environment.CODEX_HOME.trim()
    : join(homeDirectory, '.codex');
  let model = null;
  let reasoningEffort = null;
  try {
    const content = await readConfig(join(configuredHome, 'config.toml'));
    model = topLevelTomlString(content, 'model', validModel);
    reasoningEffort = topLevelTomlString(content, 'model_reasoning_effort', validReasoningEffort);
  } catch {
    // The bundled CLI will fall back to its own defaults when config.toml is absent or unreadable.
  }
  return publicConfig({ model, reasoningEffort, analysisConcurrency: DEFAULT_ANALYSIS_CONCURRENCY, source: 'local-codex-config' });
};

const readStoredSelection = async (settingsPath) => {
  let info;
  try {
    info = await lstat(settingsPath);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw configError('CODEX_RUNTIME_CONFIG_UNAVAILABLE', 'Codex 模型配置暂时无法读取', { status: 503, cause: error });
  }
  if (info.isSymbolicLink() || !info.isFile() || info.size <= 0 || info.size > MAX_SETTINGS_BYTES) {
    throw configError('CODEX_RUNTIME_CONFIG_UNSAFE', 'Codex 模型配置文件不安全', { status: 409 });
  }
  let document;
  try {
    document = JSON.parse(await readFile(settingsPath, 'utf8'));
  } catch (error) {
    throw configError('CODEX_RUNTIME_CONFIG_INVALID', 'Codex 模型配置文件无效', { status: 409, cause: error });
  }
  const keys = document && typeof document === 'object' && !Array.isArray(document)
    ? Object.keys(document).sort()
    : [];
  const legacy = keys.join(',') === 'model,reasoningEffort,version' && document.version === 1;
  const current = keys.join(',') === 'analysisConcurrency,model,reasoningEffort,version'
    && document.version === SETTINGS_VERSION;
  if (!legacy && !current) {
    throw configError('CODEX_RUNTIME_CONFIG_INVALID', 'Codex 模型配置文件版本或字段无效', { status: 409 });
  }
  return normalizeCodexRuntimeSelection({
    model: document.model,
    reasoningEffort: document.reasoningEffort,
    analysisConcurrency: legacy ? DEFAULT_ANALYSIS_CONCURRENCY : document.analysisConcurrency
  });
};

export const createCodexRuntimeConfigStore = ({
  softwareRoot,
  readFallback = readCodexRuntimeConfig
} = {}) => {
  if (typeof softwareRoot !== 'string' || !isAbsolute(softwareRoot) || typeof readFallback !== 'function') {
    throw new TypeError('softwareRoot must be an absolute path and readFallback must be a function');
  }
  const root = resolve(softwareRoot);
  const settingsRoot = join(root, 'settings');
  const settingsPath = join(settingsRoot, 'codex-runtime-config.json');
  let mutations = Promise.resolve();

  const get = async () => {
    await mutations;
    const selected = await readStoredSelection(settingsPath);
    if (!selected) return readFallback();
    return publicConfig({ ...selected, source: 'software-settings' });
  };

  const writeSelection = async (input) => {
    const selected = normalizeCodexRuntimeSelection(input);
    await mkdir(settingsRoot, { recursive: true });
    const [rootInfo, settingsInfo] = await Promise.all([lstat(root), lstat(settingsRoot)]);
    if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()
      || settingsInfo.isSymbolicLink() || !settingsInfo.isDirectory()) {
      throw configError('CODEX_RUNTIME_CONFIG_UNSAFE', 'Codex 模型配置目录不安全', { status: 409 });
    }
    try {
      let current = null;
      try {
        current = await lstat(settingsPath);
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
      if (current) {
        if (current.isSymbolicLink() || !current.isFile()) {
          throw configError('CODEX_RUNTIME_CONFIG_UNSAFE', 'Codex 模型配置文件不安全', { status: 409 });
        }
      }
      await writeJsonFileAtomic(settingsPath, { version: SETTINGS_VERSION, ...selected });
      return publicConfig({ ...selected, source: 'software-settings' });
    } catch (error) {
      if (error instanceof CodexRuntimeConfigError) throw error;
      throw configError('CODEX_RUNTIME_CONFIG_WRITE_FAILED', 'Codex 模型配置保存失败', { status: 503, cause: error });
    }
  };

  const update = (input) => {
    const operation = mutations.then(() => writeSelection(input));
    mutations = operation.catch(() => {});
    return operation;
  };

  return Object.freeze({ get, update, settingsPath });
};

export const readCodexModelLabel = async (options) => {
  const config = await readCodexRuntimeConfig(options);
  return config.model ?? 'Codex 默认模型';
};
