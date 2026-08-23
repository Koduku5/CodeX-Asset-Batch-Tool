import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);

export class ArtifactToolLoadError extends Error {
  constructor(message, { cause = null } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = "ArtifactToolLoadError";
    this.code = "ARTIFACT_TOOL_UNAVAILABLE";
  }
}

export const loadArtifactTool = async () => {
  const packagedModuleRoot = String(process.env.KA_NODE_MODULES ?? "").trim();
  const moduleRoots = packagedModuleRoot
    ? [packagedModuleRoot]
    : [
        process.env.CODEX_NODE_MODULES,
        ...(process.env.NODE_PATH?.split(path.delimiter) ?? []),
        path.join(
          os.homedir(),
          ".cache",
          "codex-runtimes",
          "codex-primary-runtime",
          "dependencies",
          "node",
          "node_modules",
        ),
      ].filter(Boolean);

  const candidates = packagedModuleRoot ? moduleRoots : [undefined, ...moduleRoots];
  const failures = [];
  for (const moduleRoot of candidates) {
    let entry;
    try {
      entry = moduleRoot
        ? require.resolve("@oai/artifact-tool", { paths: [path.dirname(moduleRoot)] })
        : require.resolve("@oai/artifact-tool");
    } catch (error) {
      if (error?.code === "MODULE_NOT_FOUND") continue;
      throw error;
    }
    try {
      return await import(pathToFileURL(entry).href);
    } catch (error) {
      failures.push(`${entry}: ${error?.message ?? error}`);
    }
  }

  throw new ArtifactToolLoadError(failures.length
    ? `找到但无法加载 @oai/artifact-tool：${failures.join(" | ")}`
    : packagedModuleRoot
      ? `KA_NODE_MODULES 无法解析 @oai/artifact-tool：${packagedModuleRoot}`
      : "找不到 @oai/artifact-tool。请使用 Codex 工作区运行时，或通过 CODEX_NODE_MODULES 指定 node_modules。");
};
