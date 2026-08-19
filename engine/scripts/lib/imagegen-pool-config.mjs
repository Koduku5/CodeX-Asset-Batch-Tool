import { isObject, readJsonFile, writeJsonAtomic } from "./pipeline_runtime.mjs";

export const IMAGEGEN_POOL_CONFIG_VERSION = 1;

const validConcurrency = (value) => Number.isInteger(value) && value >= 1 && value <= 4;

export const normalizeImagegenPoolConfig = (value, fallbackConcurrency = 3) => {
  if (!validConcurrency(fallbackConcurrency)) {
    throw new TypeError("ImageGen 池默认并发必须是 1–4 的整数");
  }
  if (value === null || value === undefined) {
    return { version: IMAGEGEN_POOL_CONFIG_VERSION, configuredConcurrency: fallbackConcurrency };
  }
  if (!isObject(value)
    || value.version !== IMAGEGEN_POOL_CONFIG_VERSION
    || !validConcurrency(value.configuredConcurrency)
    || Object.keys(value).some((key) => !["version", "configuredConcurrency", "updatedAt"].includes(key))
    || (value.updatedAt !== undefined
      && (typeof value.updatedAt !== "string" || !Number.isFinite(Date.parse(value.updatedAt))))) {
    throw new Error("ImageGen 池并发配置无效");
  }
  return { ...value };
};

export const readImagegenPoolConfig = async (configPath, fallbackConcurrency = 3) => (
  normalizeImagegenPoolConfig(await readJsonFile(configPath, {
    fallback: null,
    label: "ImageGen 池并发配置",
    retries: 2,
  }), fallbackConcurrency)
);

export const writeImagegenPoolConfig = async (configPath, configuredConcurrency) => {
  const config = normalizeImagegenPoolConfig({
    version: IMAGEGEN_POOL_CONFIG_VERSION,
    configuredConcurrency,
    updatedAt: new Date().toISOString(),
  });
  await writeJsonAtomic(configPath, config);
  return config;
};
