import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { createReadStream } from "node:fs";
import crypto from "node:crypto";

import {
  assertSafeOutputPath,
  cleanText,
  hasExactKeys,
  parseJsonText,
  readValidatedPngInfo,
} from "./pipeline_runtime.mjs";
import {
  MAX_REVISION_PROMPT_CHARS,
  SHA256_PATTERN,
  isIsoDateTime,
} from "./image-revision/constants.mjs";
import {
  encodedPngSha256,
  outputReferencesSavedPath,
  submittedPromptFromExecInput,
} from "./imagegen-prompt-evidence/exec-wrapper.mjs";

export { outputReferencesSavedPath, submittedPromptFromExecInput };

export const IMAGEGEN_PROMPT_EVIDENCE_VERSION = 1;
export const IMAGEGEN_PROMPT_EVIDENCE_KIND = "imagegen-revised-prompt-evidence";
export const MAX_IMAGEGEN_PROMPT_EVIDENCE_BYTES = 512 * 1024;

const UUID_PATTERN =
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const CALL_ID_PATTERN =
  /^exec-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const CLAIM_TYPES = Object.freeze(["generation", "revision"]);
const EVIDENCE_KEYS = Object.freeze([
  "version",
  "kind",
  "claimType",
  "claimId",
  "nonce",
  "sessionId",
  "callId",
  "eventTimestamp",
  "savedImageSha256",
  "revisedPrompt",
]);

const exactString = (value, label, maxLength) => {
  if (typeof value !== "string" || !value.trim() || value.length > maxLength) {
    throw new Error(`${label} 不是受支持的非空字符串`);
  }
  return value;
};

const normalizedPath = (value) => {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
};

export const validateImagegenPromptEvidence = (value) => {
  if (
    !hasExactKeys(value, EVIDENCE_KEYS) ||
    value.version !== IMAGEGEN_PROMPT_EVIDENCE_VERSION ||
    value.kind !== IMAGEGEN_PROMPT_EVIDENCE_KIND ||
    !CLAIM_TYPES.includes(value.claimType) ||
    !cleanText(value.claimId) ||
    value.claimId.length > 512 ||
    !UUID_PATTERN.test(value.nonce) ||
    !UUID_PATTERN.test(value.sessionId) ||
    !CALL_ID_PATTERN.test(value.callId) ||
    !isIsoDateTime(value.eventTimestamp) ||
    !SHA256_PATTERN.test(value.savedImageSha256)
  ) {
    throw new Error("ImageGen 实际提示词证据结构无效");
  }
  exactString(value.revisedPrompt, "ImageGen revised_prompt", MAX_REVISION_PROMPT_CHARS);
  return Object.freeze({ ...value });
};

export const makeImagegenPromptEvidence = (value) =>
  validateImagegenPromptEvidence({
    version: IMAGEGEN_PROMPT_EVIDENCE_VERSION,
    kind: IMAGEGEN_PROMPT_EVIDENCE_KIND,
    ...value,
  });

export const completeRecoveryImagegenPromptEvidence = ({
  evidence,
  expectedPrompt,
  expectedPromptSha256,
}) => {
  if (evidence === null) return null;
  const frozenPrompt = exactString(
    expectedPrompt,
    "当前 claim ImageGen prompt",
    MAX_REVISION_PROMPT_CHARS,
  );
  if (!SHA256_PATTERN.test(expectedPromptSha256)
    || crypto.createHash("sha256").update(frozenPrompt, "utf8").digest("hex")
      !== expectedPromptSha256) {
    throw new Error("当前 claim ImageGen prompt 与不可变调用回执不一致");
  }
  if (evidence?.revisedPrompt !== null) {
    return validateImagegenPromptEvidence(evidence);
  }
  return validateImagegenPromptEvidence({
    ...evidence,
    // App Server legitimately omits revisedPrompt when ImageGen used the
    // immutable prompt submitted for this exact queue claim.  The engine owns
    // that frozen prompt and proves it against the immutable invocation
    // receipt before completing the evidence.  No prompt is inferred from a
    // different turn or invocation.
    revisedPrompt: frozenPrompt,
  });
};

export const readImagegenPromptEvidence = async (
  evidencePath,
  { allowMissing = false } = {},
) => {
  let stat;
  try {
    stat = await fs.lstat(evidencePath);
  } catch (error) {
    if (error?.code === "ENOENT" && allowMissing) return null;
    throw error;
  }
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    stat.size <= 0 ||
    stat.size > MAX_IMAGEGEN_PROMPT_EVIDENCE_BYTES
  ) {
    throw new Error("ImageGen 实际提示词证据不是安全的普通 JSON 文件");
  }
  return validateImagegenPromptEvidence(
    parseJsonText(await fs.readFile(evidencePath, "utf8"), "ImageGen 实际提示词证据"),
  );
};

export const writeImagegenPromptEvidence = async ({
  evidenceRoot,
  evidencePath,
  evidence,
}) => {
  const normalized = validateImagegenPromptEvidence(evidence);
  await fs.mkdir(evidenceRoot, { recursive: true });
  await assertSafeOutputPath(evidenceRoot, evidencePath);
  const existing = await readImagegenPromptEvidence(evidencePath, { allowMissing: true });
  if (existing) {
    if (JSON.stringify(existing) !== JSON.stringify(normalized)) {
      throw new Error("当前 claim 已存在不同的 ImageGen 实际提示词证据，禁止覆盖");
    }
    return { evidence: existing, reused: true };
  }
  const tempPath = path.join(
    evidenceRoot,
    `.prompt-evidence.${process.pid}.${crypto.randomUUID()}.tmp`,
  );
  let handle;
  try {
    handle = await fs.open(tempPath, "wx", 0o600);
    await handle.writeFile(`${JSON.stringify(normalized, null, 2)}\n`, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    await fs.link(tempPath, evidencePath);
    return { evidence: normalized, reused: false };
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
    const concurrent = await readImagegenPromptEvidence(evidencePath);
    if (JSON.stringify(concurrent) !== JSON.stringify(normalized)) {
      throw new Error("当前 claim 已并发写入不同的 ImageGen 实际提示词证据，禁止覆盖");
    }
    return { evidence: concurrent, reused: true };
  } finally {
    await handle?.close().catch(() => {});
    await fs.rm(tempPath, { force: true }).catch(() => {});
  }
};

export const removeImagegenPromptEvidence = async ({ evidenceRoot, evidencePath }) => {
  await fs.mkdir(evidenceRoot, { recursive: true });
  await assertSafeOutputPath(evidenceRoot, evidencePath);
  try {
    const stat = await fs.lstat(evidencePath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error("ImageGen 实际提示词证据清理目标不是安全普通文件");
    }
    await fs.unlink(evidencePath);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
};

export const assertImagegenPromptEvidenceMatchesClaim = ({
  evidence,
  claimType,
  claimId,
  nonce,
  outputSha256,
}) => {
  const normalized = validateImagegenPromptEvidence(evidence);
  if (
    normalized.claimType !== claimType ||
    normalized.claimId !== claimId ||
    normalized.nonce !== nonce ||
    normalized.savedImageSha256 !== outputSha256
  ) {
    throw new Error("ImageGen 实际提示词证据与当前 claim 或输出 PNG 不一致");
  }
  return normalized;
};

export const generatedImagePathFromEvidence = (
  evidence,
  generatedImageRoot = defaultCodexRoots().generatedImageRoot,
) => {
  const normalized = validateImagegenPromptEvidence(evidence);
  return path.join(
    path.resolve(generatedImageRoot),
    normalized.sessionId,
    `${normalized.callId}.png`,
  );
};

const defaultCodexRoots = () => {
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

const recentSessionLogs = async (roots, sinceMs) => {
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

const generatedPathsFromOutput = (output, generatedImageRoot) => {
  const text = typeof output === "string" ? output : JSON.stringify(output ?? "");
  const normalized = text.replaceAll("\\\\", "\\").replaceAll("\\/", "/");
  const pattern = /(?:[A-Za-z]:)?[^"'\r\n]*?generated_images[\\/][a-f0-9-]{36}[\\/]exec-[a-f0-9-]{36}\.png/giu;
  return [...normalized.matchAll(pattern)].map((match) => {
    const value = match[0].trim();
    const marker = value.toLowerCase().lastIndexOf("generated_images");
    if (marker < 0) return null;
    const suffix = value.slice(marker + "generated_images".length)
      .replace(/^[\\/]+/u, "")
      .replaceAll("/", path.sep)
      .replaceAll("\\", path.sep);
    return path.join(generatedImageRoot, suffix);
  }).filter(Boolean);
};

export const findImagegenOutputByPrompt = async ({
  expectedPrompt,
  claimedAt,
  generatedImageRoot,
  sessionRoots,
}) => {
  const prompt = exactString(expectedPrompt, "当前 claim ImageGen prompt", MAX_REVISION_PROMPT_CHARS);
  const claimedTime = Date.parse(claimedAt);
  if (!Number.isFinite(claimedTime)) throw new Error("ImageGen claim 时间无效");
  const defaults = defaultCodexRoots();
  const imageRoot = path.resolve(generatedImageRoot ?? defaults.generatedImageRoot);
  const roots = sessionRoots ?? defaults.sessionRoots;
  const logs = await recentSessionLogs(roots, claimedTime - 120_000);
  const candidates = new Map();
  for (const entry of logs) {
    const input = createReadStream(entry.path, { encoding: "utf8" });
    const lines = readline.createInterface({ input, crlfDelay: Infinity });
    const matchingCalls = new Set();
    try {
      for await (const line of lines) {
        let event;
        try { event = JSON.parse(line); } catch { continue; }
        const payload = event?.payload;
        if (event?.type === "response_item"
          && payload?.type === "custom_tool_call"
          && payload?.name === "exec"
          && typeof payload.call_id === "string"
          && submittedPromptFromExecInput(payload.input) === prompt) {
          matchingCalls.add(payload.call_id);
          continue;
        }
        if (event?.type !== "response_item"
          || payload?.type !== "custom_tool_call_output"
          || !matchingCalls.has(payload.call_id)
          || !isIsoDateTime(event.timestamp)
          || Date.parse(event.timestamp) < claimedTime - 120_000) continue;
        for (const generatedPath of generatedPathsFromOutput(payload.output, imageRoot)) {
          let canonical;
          try { canonical = await fs.realpath(generatedPath); } catch { continue; }
          const relative = path.relative(await fs.realpath(imageRoot), canonical);
          if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) continue;
          const png = await readValidatedPngInfo(canonical);
          // Deduplicate by canonical identity, but preserve the path spelling
          // reconstructed from the immutable tool output. Prompt-evidence
          // matching is deliberately exact and Windows realpath may otherwise
          // rewrite casing or an 8.3 segment that was present in the JSONL.
          if (png) candidates.set(normalizedPath(canonical), generatedPath);
        }
      }
    } finally {
      lines.close();
      input.destroy();
    }
  }
  if (candidates.size > 1) {
    throw new Error("同一 claim 找到多个可能的 ImageGen 输出，禁止猜测");
  }
  if (candidates.size === 1) return [...candidates.values()][0];
  const error = new Error("ImageGen 输出或会话证据尚未刷盘");
  error.code = "IMAGEGEN_EVIDENCE_NOT_FLUSHED";
  throw error;
};

const findSessionLogs = async (roots, sessionId) => {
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

const readMatchingEvents = async ({
  logs, savedPath, savedPathHints = [savedPath], callId, savedImageSha256,
}) => {
  const events = new Map();
  const wrappedEvents = new Map();
  let wrappedCallCount = 0;
  let wrappedOutputCount = 0;
  let conflictingLegacyCount = 0;
  for (const logPath of logs) {
    const input = createReadStream(logPath, { encoding: "utf8" });
    const lines = readline.createInterface({ input, crlfDelay: Infinity });
    const pendingExecCalls = new Map();
    const pendingExecOutputs = [];
    try {
      for await (const line of lines) {
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          continue;
        }
        const payload = event?.payload;
        if (event?.type === "response_item"
          && payload?.type === "custom_tool_call"
          && payload?.name === "exec"
          && typeof payload.call_id === "string") {
          const submittedPrompt = submittedPromptFromExecInput(payload.input);
          if (submittedPrompt) {
            pendingExecCalls.set(payload.call_id, submittedPrompt);
            wrappedCallCount += 1;
          }
          continue;
        }
        if (event?.type === "response_item"
          && payload?.type === "custom_tool_call_output"
          && isIsoDateTime(event?.timestamp)) {
          pendingExecOutputs.push({ event, payload });
          wrappedOutputCount += 1;
          continue;
        }
        const completedItem = payload?.item;
        if (event?.type === "event_msg"
          && payload?.type === "item_completed"
          && completedItem?.type === "Extension"
          && completedItem?.kind === "image_gen.generation"
          && completedItem?.id === callId
          && completedItem?.status === "completed"
          && isIsoDateTime(event?.timestamp)) {
          let eventSavedPath = "";
          try {
            eventSavedPath = await fs.realpath(completedItem.savedPath ?? "");
          } catch {
            continue;
          }
          if (normalizedPath(eventSavedPath) !== normalizedPath(savedPath)
            || encodedPngSha256(completedItem.result) !== savedImageSha256) {
            conflictingLegacyCount += 1;
            continue;
          }
          const revisedPrompt = exactString(
            completedItem.revisedPrompt,
            "image_gen.generation.item.revisedPrompt",
            MAX_REVISION_PROMPT_CHARS,
          );
          const key = JSON.stringify([event.timestamp, callId, revisedPrompt]);
          events.set(key, {
            eventTimestamp: event.timestamp,
            revisedPrompt,
            submittedPrompt: null,
          });
          continue;
        }
        if (!line.includes('"image_generation_end"')
          || !line.includes('"revised_prompt"')
          || !line.includes(callId)) continue;
        let eventSavedPath = "";
        try {
          eventSavedPath = await fs.realpath(payload?.saved_path ?? "");
        } catch {
          continue;
        }
        if (event?.type !== "event_msg"
          || payload?.type !== "image_generation_end"
          || payload?.status !== "completed"
          || payload?.call_id !== callId
          || !isIsoDateTime(event?.timestamp)) {
          continue;
        }
        if (normalizedPath(eventSavedPath) !== normalizedPath(savedPath)) {
          conflictingLegacyCount += 1;
          continue;
        }
        const revisedPrompt = exactString(
          payload.revised_prompt,
          "image_generation_end.payload.revised_prompt",
          MAX_REVISION_PROMPT_CHARS,
        );
        const key = JSON.stringify([event.timestamp, callId, revisedPrompt]);
        events.set(key, { eventTimestamp: event.timestamp, revisedPrompt, submittedPrompt: null });
      }
      for (const { event, payload } of pendingExecOutputs) {
        const submittedPrompt = pendingExecCalls.get(payload.call_id);
        if (!submittedPrompt
          || !savedPathHints.some((candidate) => (
            outputReferencesSavedPath(payload.output, candidate, savedImageSha256)
          ))) continue;
        const key = JSON.stringify([event.timestamp, callId, submittedPrompt]);
        wrappedEvents.set(key, {
          eventTimestamp: event.timestamp,
          // The current protocol has no separate revised_prompt field.  The
          // exact submitted tool argument occupies the existing evidence field
          // so downstream schemas remain compatible and immutable.
          revisedPrompt: submittedPrompt,
          submittedPrompt,
        });
      }
    } finally {
      lines.close();
      input.destroy();
    }
  }
  if (events.size > 1 || (events.size === 0 && wrappedEvents.size > 1)) {
    throw new Error("生成图片对应多个冲突的 ImageGen 提示词证据，禁止猜测");
  }
  if (events.size === 0 && wrappedEvents.size === 0 && conflictingLegacyCount > 0) {
    throw new Error("ImageGen 会话证据中的 saved_path 与当前生成图片不一致");
  }
  if (events.size === 1) return [...events.values()][0];
  if (wrappedEvents.size === 1) return [...wrappedEvents.values()][0];
  if (events.size === 0) {
    const failure = new Error(
      `未找到与生成图片精确对应的 ImageGen 提示词证据（exec=${wrappedCallCount}, output=${wrappedOutputCount}）`,
    );
    // A generated PNG can become visible before the append-only JSONL has
    // flushed either the tool call or its output. Absence is therefore
    // transient; conflicts and mismatched prompts are rejected above.
    failure.code = "IMAGEGEN_EVIDENCE_NOT_FLUSHED";
    throw failure;
  }
  return [...events.values()][0];
};

const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

const readMatchingEventWithFlushRetry = async (input) => {
  const retryDelays = [0, 100, 250, 500];
  let lastError;
  for (let attempt = 0; attempt < retryDelays.length; attempt += 1) {
    if (retryDelays[attempt] > 0) await wait(retryDelays[attempt]);
    try {
      return await readMatchingEvents(input);
    } catch (error) {
      lastError = error;
      if (error?.code !== "IMAGEGEN_EVIDENCE_NOT_FLUSHED") throw error;
    }
  }
  throw lastError;
};

export const collectImagegenPromptEvidence = async ({
  generatedImagePath,
  claimType,
  claimId,
  nonce,
  expectedPrompt,
  generatedImageRoot,
  sessionRoots,
}) => {
  const defaults = defaultCodexRoots();
  const imageRoot = path.resolve(generatedImageRoot ?? defaults.generatedImageRoot);
  const roots = sessionRoots ?? defaults.sessionRoots;
  await assertSafeOutputPath(imageRoot, generatedImagePath, { targetMayBeMissing: false });
  const [realImageRoot, realImagePath] = await Promise.all([
    fs.realpath(imageRoot),
    fs.realpath(generatedImagePath),
  ]);
  const relative = path.relative(realImageRoot, realImagePath);
  const segments = relative.split(path.sep);
  if (
    segments.length !== 2 ||
    !UUID_PATTERN.test(segments[0]) ||
    !CALL_ID_PATTERN.test(path.basename(segments[1], ".png")) ||
    path.extname(segments[1]).toLowerCase() !== ".png"
  ) {
    throw new Error("ImageGen 返回图片不在受支持的会话缓存路径中");
  }
  const sessionId = segments[0];
  const callId = path.basename(segments[1], ".png");
  if (segments[1] !== `${callId}.png`) {
    throw new Error("ImageGen 返回图片文件名与 call_id 不一致");
  }
  const png = await readValidatedPngInfo(realImagePath);
  if (!png) throw new Error("ImageGen 返回图片不是完整有效的 PNG");
  const logs = await findSessionLogs(roots, sessionId);
  const event = await readMatchingEventWithFlushRetry({
    logs,
    savedPath: realImagePath,
    savedPathHints: [generatedImagePath, realImagePath],
    callId,
    savedImageSha256: png.sha256,
  });
  if (event.submittedPrompt !== null && expectedPrompt !== undefined) {
    const expected = exactString(
      expectedPrompt,
      "当前 claim ImageGen prompt",
      MAX_REVISION_PROMPT_CHARS,
    );
    if (event.submittedPrompt !== expected) {
      throw new Error("ImageGen 工具调用 prompt 与当前 claim 的定稿 prompt 不一致");
    }
  }
  return makeImagegenPromptEvidence({
    claimType,
    claimId,
    nonce,
    sessionId,
    callId,
    eventTimestamp: event.eventTimestamp,
    savedImageSha256: png.sha256,
    revisedPrompt: event.revisedPrompt,
  });
};
