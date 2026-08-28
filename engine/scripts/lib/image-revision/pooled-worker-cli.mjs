import path from "node:path";

import { cleanText } from "../pipeline_runtime.mjs";
import { REVISION_BATCH_ID_PATTERN } from "./constants.mjs";
import {
  completePooledImageRevisionWorker,
  failPooledImageRevisionWorker,
  getPooledImageRevisionWorkerStatus,
  recoverPooledImageRevisionClaim,
  startPooledImageRevisionWorker,
} from "./pooled-worker.mjs";

const EXECUTION_ID_PATTERN = /^execution-[a-f0-9]{32}$/u;
const ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/u;

const usage = () => {
  throw new Error(
    "用法：node imagegen_worker.mjs <项目根> gallery <status|start|complete-and-next|fail-and-next> --execution-id <execution-id> --batch-id <batchId> --slot <1-4> --concurrency <1-4> [--claim-id <claimId>] [--generated-path <PNG路径>|--error-code <代码>]",
  );
};

const parse = (args) => {
  if (args.length < 11 || args[1] !== "gallery") usage();
  const command = args[2];
  if (!["status", "start", "complete-and-next", "fail-and-next"].includes(command)) usage();
  const options = {
    root: path.resolve(args[0]),
    command,
    executionId: "",
    batchId: "",
    slot: 0,
    concurrency: 0,
    claimId: "",
    generatedPath: "",
    errorCode: "",
  };
  for (let index = 3; index < args.length; index += 2) {
    const flag = args[index];
    const value = args[index + 1];
    if (!value) usage();
    if (flag === "--execution-id" && !options.executionId) options.executionId = cleanText(value);
    else if (flag === "--batch-id" && !options.batchId) options.batchId = cleanText(value);
    else if (flag === "--slot" && options.slot === 0) options.slot = Number(value);
    else if (flag === "--concurrency" && options.concurrency === 0) options.concurrency = Number(value);
    else if (flag === "--claim-id" && !options.claimId) options.claimId = cleanText(value);
    else if (flag === "--generated-path" && !options.generatedPath) options.generatedPath = path.resolve(value);
    else if (flag === "--error-code" && !options.errorCode) options.errorCode = cleanText(value);
    else usage();
  }
  if (!EXECUTION_ID_PATTERN.test(options.executionId)
    || !REVISION_BATCH_ID_PATTERN.test(options.batchId)
    || !Number.isInteger(options.slot) || options.slot < 1 || options.slot > 4
    || !Number.isInteger(options.concurrency) || options.concurrency < 1 || options.concurrency > 4
    || options.slot > options.concurrency) usage();
  if (command === "complete-and-next" && !options.generatedPath) usage();
  if (command === "fail-and-next" && !ERROR_CODE_PATTERN.test(options.errorCode)) usage();
  if (["complete-and-next", "fail-and-next"].includes(command)
    && options.claimId && !/^[a-f0-9-]{36}$/u.test(options.claimId)) usage();
  return options;
};

export const runGalleryImagegenWorker = async (args) => {
  const options = parse(args);
  if (options.command === "status") {
    const result = await getPooledImageRevisionWorkerStatus(options);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  let current = null;
  let outcome = null;
  if (options.command !== "start") {
    const recovery = await recoverPooledImageRevisionClaim(options);
    const settlementOptions = recovery.recovered ? null : {
      ...options,
      claimId: options.claimId || cleanText(recovery.state?.workerReceiptNonce),
    };
    if (recovery.recovered) {
      current = recovery.recovered;
      outcome = "recovered";
    } else if (options.command === "complete-and-next") {
      current = await completePooledImageRevisionWorker(settlementOptions);
      outcome = "completed";
    } else if (recovery.state.generatedImagePath) {
      try {
        current = await completePooledImageRevisionWorker({
          ...settlementOptions,
          generatedPath: path.resolve(recovery.state.generatedImagePath),
        });
        outcome = "recovered";
      } catch (error) {
        if (!/(?:提示词证据|ImageGen 返回图片|输出 PNG|定稿 prompt|claim 已变化|不属于当前)/u.test(
          String(error?.message ?? ""),
        )) throw error;
      }
    }
    if (!outcome && options.command === "fail-and-next") {
      current = await failPooledImageRevisionWorker(settlementOptions);
      outcome = "failed";
    }
  }
  const next = await startPooledImageRevisionWorker(options);
  const result = options.command === "start"
    ? next
    : { [outcome]: current, next };
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
};
