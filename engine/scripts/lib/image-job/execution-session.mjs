import path from "node:path";

import {
  cleanText,
  readProjectExecutionLease,
  releaseProjectExecutionLease,
  renewProjectExecutionLease,
} from "../pipeline_runtime.mjs";

const EXECUTION_ID = /^execution-[a-f0-9]{32}$/u;
const SESSION_TTL_MS = 5 * 60 * 1000;
const usage = (command) => {
  const suffix = command === "get"
    ? "[--resume | --only-key <queue-key>] [--execution-id <execution-id>]"
    : "<queue-key> <completed|failed> [--execution-id <execution-id>]";
  throw new Error(`用法：node ${command === "get" ? "get_next_image_job" : "update_image_progress"}.mjs <skill-root> ${suffix}`);
};

export function parseImageJobCommandArguments(args) {
  if (!Array.isArray(args) || !cleanText(args[0])) usage("get");
  let resume = false;
  let onlyKey = "";
  let executionId = "";
  for (let index = 1; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--resume" && !resume && !onlyKey) {
      resume = true;
      continue;
    }
    if (argument === "--only-key" && !resume && !onlyKey && cleanText(args[index + 1])) {
      onlyKey = cleanText(args[index + 1]);
      index += 1;
      continue;
    }
    if (argument === "--execution-id" && !executionId && EXECUTION_ID.test(cleanText(args[index + 1]))) {
      executionId = cleanText(args[index + 1]);
      index += 1;
      continue;
    }
    usage("get");
  }
  return Object.freeze({ skillRoot: path.resolve(args[0]), resume, onlyKey, executionId });
}

export function parseImageProgressCommandArguments(args) {
  if (!Array.isArray(args) || !cleanText(args[0]) || !cleanText(args[1])) usage("update");
  const status = cleanText(args[2]);
  if (!["completed", "failed"].includes(status)) usage("update");
  const hasExecutionId = args.length === 5
    && args[3] === "--execution-id"
    && EXECUTION_ID.test(cleanText(args[4]));
  if (!(args.length === 3 || hasExecutionId)) usage("update");
  return Object.freeze({
    skillRoot: path.resolve(args[0]),
    key: cleanText(args[1]),
    status,
    executionId: hasExecutionId ? cleanText(args[4]) : "",
  });
}

const expiresAt = (nowMs) => new Date(nowMs + SESSION_TTL_MS).toISOString();
const sessionError = (message, code = "PROJECT_EXECUTION_BUSY") => {
  const error = new Error(message);
  error.code = code;
  return error;
};

export async function ensureImageGenerationExecutionSession(
  cacheDir,
  executionId,
  { now = Date.now } = {},
) {
  if (!executionId) return null;
  let current = await readProjectExecutionLease(cacheDir);
  if (current && (current.owner !== "builtin-imagegen" || current.executionId !== executionId)) {
    throw sessionError(`项目已由其他执行会话占用：${current.owner}:${current.executionId}`);
  }
  if (!current) {
    throw sessionError("内置 ImageGen 执行租约不存在，必须重新从原生交接入口启动", "PROJECT_EXECUTION_LOST");
  }
  const nowMs = now();
  return renewProjectExecutionLease(cacheDir, { executionId, owner: "builtin-imagegen" }, {
    state: "running",
    phase: "generation",
    label: "内置 ImageGen 批量出图",
    expiresAt: expiresAt(nowMs),
  });
}

export async function renewImageGenerationExecutionSession(
  cacheDir,
  executionId,
  { now = Date.now } = {},
) {
  if (!executionId) return null;
  const current = await readProjectExecutionLease(cacheDir);
  if (!current || current.owner !== "builtin-imagegen" || current.executionId !== executionId) {
    throw sessionError("内置 ImageGen 执行租约已丢失，禁止释放当前任务锁", "PROJECT_EXECUTION_LOST");
  }
  return renewProjectExecutionLease(cacheDir, { executionId, owner: "builtin-imagegen" }, {
    state: "running",
    phase: "generation",
    label: "内置 ImageGen 批量出图",
    expiresAt: expiresAt(now()),
  });
}

export async function completeImageGenerationExecutionSession(cacheDir, session) {
  if (!session?.executionId) return false;
  return releaseProjectExecutionLease(cacheDir, {
    executionId: session.executionId,
    owner: "builtin-imagegen",
    token: session.token,
  });
}
