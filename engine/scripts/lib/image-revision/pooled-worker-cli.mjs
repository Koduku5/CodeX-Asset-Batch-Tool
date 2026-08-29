import path from "node:path";

import { cleanText } from "../pipeline_runtime.mjs";
import { REVISION_BATCH_ID_PATTERN } from "./constants.mjs";
import {
  getPooledImageRevisionWorkerStatus,
} from "./pooled-worker.mjs";

const EXECUTION_ID_PATTERN = /^execution-[a-f0-9]{32}$/u;
const ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/u;

const globalSchedulerRequired = () => {
  const error = new Error("Gallery ImageGen 结算必须由账号级全局 scheduler 与 RecoveryPort 授权");
  error.code = "GLOBAL_SCHEDULER_REQUIRED";
  error.deterministicPreAdmission = true;
  error.outcomeUnknown = false;
  throw error;
};

const usage = () => {
  throw new Error(
    "用法：node imagegen_worker.mjs <项目根> gallery <status|start|complete|fail|complete-and-next|fail-and-next> --execution-id <execution-id> --batch-id <batchId> --slot <1-4> --concurrency <1-4> [非 status 必须显式携带 --project-id <projectId> --lane <gallery-revision|gallery-derivation> --claim-id <claimId> --nonce <uuid-v4> --fence-epoch <n> --runtime-generation <32位hex>] [--generated-path <PNG路径>|--error-code <代码>]",
  );
};

const parse = (args) => {
  if (args.length < 11 || args[1] !== "gallery") usage();
  const command = args[2];
  if (!["status", "start", "complete", "fail", "complete-and-next", "fail-and-next"].includes(command)) usage();
  const options = {
    root: path.resolve(args[0]),
    command,
    executionId: "",
    batchId: "",
    slot: 0,
    concurrency: 0,
    projectId: "",
    lane: "",
    claimId: "",
    nonce: "",
    fenceEpoch: null,
    runtimeGeneration: "",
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
    else if (flag === "--project-id" && !options.projectId) options.projectId = cleanText(value);
    else if (flag === "--lane" && !options.lane) options.lane = cleanText(value);
    else if (flag === "--claim-id" && !options.claimId) options.claimId = cleanText(value);
    else if (flag === "--nonce" && !options.nonce) options.nonce = cleanText(value);
    else if (flag === "--fence-epoch" && options.fenceEpoch === null) options.fenceEpoch = Number(value);
    else if (flag === "--runtime-generation" && !options.runtimeGeneration) {
      options.runtimeGeneration = cleanText(value);
    }
    else if (flag === "--generated-path" && !options.generatedPath) options.generatedPath = path.resolve(value);
    else if (flag === "--error-code" && !options.errorCode) options.errorCode = cleanText(value);
    else usage();
  }
  if (!EXECUTION_ID_PATTERN.test(options.executionId)
    || !REVISION_BATCH_ID_PATTERN.test(options.batchId)
    || !Number.isInteger(options.slot) || options.slot < 1 || options.slot > 4
    || !Number.isInteger(options.concurrency) || options.concurrency < 1 || options.concurrency > 4
    || options.slot > options.concurrency) usage();
  if (["complete", "complete-and-next"].includes(command) && !options.generatedPath) usage();
  if (["fail", "fail-and-next"].includes(command)
    && !ERROR_CODE_PATTERN.test(options.errorCode)) usage();
  if (command !== "status") {
    if (!options.projectId
      || !["gallery-revision", "gallery-derivation"].includes(options.lane)
      || !options.claimId
      || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(options.nonce)
      || !Number.isSafeInteger(options.fenceEpoch) || options.fenceEpoch < 0
      || !/^[a-f0-9]{32}$/u.test(options.runtimeGeneration)) usage();
    options.claimFence = {
      projectId: options.projectId,
      lane: options.lane,
      executionId: options.executionId,
      slot: options.slot,
      claimId: options.claimId,
      nonce: options.nonce,
      fenceEpoch: options.fenceEpoch,
      runtimeGeneration: options.runtimeGeneration,
    };
  }
  return options;
};

export const runGalleryImagegenWorker = async (args) => {
  const options = parse(args);
  if (options.command === "status") {
    const result = await getPooledImageRevisionWorkerStatus(options);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  globalSchedulerRequired();
};
