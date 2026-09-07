import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { cleanText } from '../pipeline_runtime.mjs';

export const defaultCodexRoots = () => {
  const configuredRoot = cleanText(process.env.CODEX_HOME);
  const codexRoot = configuredRoot
    ? path.resolve(configuredRoot)
    : path.join(os.homedir(), ".codex");
  return {
    generatedImageRoot: path.join(codexRoot, "generated_images"),
    sessionRoots: [
      path.join(codexRoot, "sessions"),
      path.join(codexRoot, "archived_sessions"),
    ],
  };
};

export const recentSessionLogs = async (roots, sinceMs) => {
  const matches = [];
  let visited = 0;
  const visit = async (directory, depth) => {
    if (depth > 5) return;
    let entries;
    try {
      entries = await fs.readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (error?.code === "ENOENT") return;
      throw error;
    }
    for (const entry of entries) {
      visited += 1;
      if (visited > 50_000) throw new Error("Codex 会话目录规模异常，已停止检索");
      if (entry.isSymbolicLink()) continue;
      const candidate = path.join(directory, entry.name);
      if (entry.isDirectory()) await visit(candidate, depth + 1);
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        const info = await fs.stat(candidate);
        if (info.mtimeMs >= sinceMs) matches.push({ path: candidate, mtimeMs: info.mtimeMs });
      }
    }
  };
  for (const root of roots) await visit(root, 0);
  return matches.sort((left, right) => right.mtimeMs - left.mtimeMs).slice(0, 200);
};

export const findSessionLogs = async (roots, sessionId) => {
  const matches = [];
  let visited = 0;
  const visit = async (directory, depth) => {
    if (depth > 5 || matches.length > 8) return;
    let entries;
    try {
      entries = await fs.readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (error?.code === "ENOENT") return;
      throw error;
    }
    for (const entry of entries) {
      visited += 1;
      if (visited > 50_000) throw new Error("Codex 会话目录规模异常，已停止检索");
      const candidate = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        await visit(candidate, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith(`${sessionId}.jsonl`)) {
        matches.push(candidate);
      }
    }
  };
  for (const root of roots) await visit(root, 0);
  if (!matches.length) {
    const error = new Error(`未找到 ImageGen 会话日志：${sessionId}`);
    error.code = "IMAGEGEN_EVIDENCE_NOT_FLUSHED";
    throw error;
  }
  return matches;
};
