/** Thin CLI router for pooled ImageGen generation and gallery revision workers. */
import path from "node:path";

import { cleanText } from "../lib/pipeline_runtime.mjs";
import { runImageGenerationWorkerCommand } from "../lib/image-job/pooled-worker.mjs";

const EXECUTION_ID = /^execution-[a-f0-9]{32}$/u;
const ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/u;

const usage = () => {
  throw new Error(
    "用法：node imagegen_worker.mjs <项目根> generation <status|start|complete|fail|complete-and-next|fail-and-next> --execution-id <execution-id> --slot <1-4> [非 status 必须显式携带 --project-id <projectId> --lane generation --claim-id <claimId> --nonce <uuid-v4> --fence-epoch <n> --runtime-generation <32位hex>] [--generated-path <PNG路径>|--error-code <代码>]",
  );
};

const parse = (args) => {
  if (args.length < 5) usage();
  const root = path.resolve(args[0]);
  const pool = args[1];
  const command = args[2];
  if (pool !== "generation"
    || !["status", "start", "complete", "fail", "complete-and-next", "fail-and-next"].includes(command)) usage();
  const options = {
    root,
    command,
    executionId: "",
    slot: 1,
    projectId: "",
    lane: "",
    claimId: "",
    nonce: "",
    fenceEpoch: null,
    runtimeGeneration: "",
    generatedPath: "",
    errorCode: "",
  };
  let slotSeen = false;
  for (let index = 3; index < args.length; index += 1) {
    const flag = args[index];
    const value = args[index + 1];
    if (!value || ![
      "--execution-id", "--slot", "--project-id", "--lane", "--claim-id", "--nonce",
      "--fence-epoch", "--runtime-generation", "--generated-path", "--error-code",
    ].includes(flag)) usage();
    index += 1;
    if (flag === "--execution-id" && !options.executionId) options.executionId = cleanText(value);
    else if (flag === "--slot" && !slotSeen) {
      options.slot = Number(value);
      slotSeen = true;
    } else if (flag === "--generated-path" && !options.generatedPath) options.generatedPath = path.resolve(value);
    else if (flag === "--project-id" && !options.projectId) options.projectId = cleanText(value);
    else if (flag === "--lane" && !options.lane) options.lane = cleanText(value);
    else if (flag === "--claim-id" && !options.claimId) options.claimId = cleanText(value);
    else if (flag === "--nonce" && !options.nonce) options.nonce = cleanText(value);
    else if (flag === "--fence-epoch" && options.fenceEpoch === null) options.fenceEpoch = Number(value);
    else if (flag === "--runtime-generation" && !options.runtimeGeneration) {
      options.runtimeGeneration = cleanText(value);
    }
    else if (flag === "--error-code" && !options.errorCode) options.errorCode = cleanText(value);
    else usage();
  }
  if (!EXECUTION_ID.test(options.executionId)
    || !slotSeen || !Number.isInteger(options.slot) || options.slot < 1 || options.slot > 4) usage();
  if (["complete", "complete-and-next"].includes(command) && !options.generatedPath) usage();
  if (["fail", "fail-and-next"].includes(command) && !ERROR_CODE.test(options.errorCode)) usage();
  if (command !== "status") {
    if (!options.projectId || options.lane !== "generation" || !options.claimId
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

const publicWorkerErrorCode = (error) => {
  const explicit = cleanText(error?.code).toUpperCase();
  if (/^[A-Z][A-Z0-9_]{0,63}$/u.test(explicit)) return explicit;
  const message = String(error?.message ?? "");
  if (/(?:claim 已变化|没有可失败的 claim|没有可恢复(?:结果|的精确 claim))/u.test(message)) {
    return "CLAIM_RETIRED";
  }
  if (/(?:不属于当前批次|不属于当前队列|槽位 claim 不属于)/u.test(message)) {
    return "EXECUTION_RETIRED";
  }
  if (/(?:提示词证据|ImageGen 返回图片|输出 PNG|定稿 prompt|持久化|提交)/u.test(message)) {
    return "WORKER_PERSISTENCE_FAILED";
  }
  return "WORKER_RUNTIME_FAILED";
};

try {
  if (process.argv[3] === "gallery") {
    const { runGalleryImagegenWorker } = await import("../lib/image-revision/pooled-worker-cli.mjs");
    await runGalleryImagegenWorker(process.argv.slice(2));
  } else {
    const result = await runImageGenerationWorkerCommand(parse(process.argv.slice(2)));
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  }
} catch (error) {
  process.stderr.write(`${publicWorkerErrorCode(error)}\n`);
  process.exitCode = 2;
}
