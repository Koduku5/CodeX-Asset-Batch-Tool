/** Thin CLI router for pooled ImageGen generation and gallery revision workers. */
import path from "node:path";

import { cleanText } from "../lib/pipeline_runtime.mjs";
import { runImageGenerationWorkerCommand } from "../lib/image-job/pooled-worker.mjs";

const EXECUTION_ID = /^execution-[a-f0-9]{32}$/u;
const ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/u;

const usage = () => {
  throw new Error(
    "用法：node imagegen_worker.mjs <项目根> generation <status|start|complete-and-next|fail-and-next> --execution-id <execution-id> --slot <1-4> [--claim-id <claimId>] [--generated-path <PNG路径>|--error-code <代码>]",
  );
};

const parse = (args) => {
  if (args.length < 5) usage();
  const root = path.resolve(args[0]);
  const pool = args[1];
  const command = args[2];
  if (pool !== "generation" || !["status", "start", "complete-and-next", "fail-and-next"].includes(command)) usage();
  const options = { root, command, executionId: "", slot: 1, claimId: "", generatedPath: "", errorCode: "" };
  let slotSeen = false;
  for (let index = 3; index < args.length; index += 1) {
    const flag = args[index];
    const value = args[index + 1];
    if (!value || !["--execution-id", "--slot", "--claim-id", "--generated-path", "--error-code"].includes(flag)) usage();
    index += 1;
    if (flag === "--execution-id" && !options.executionId) options.executionId = cleanText(value);
    else if (flag === "--slot" && !slotSeen) {
      options.slot = Number(value);
      slotSeen = true;
    } else if (flag === "--generated-path" && !options.generatedPath) options.generatedPath = path.resolve(value);
    else if (flag === "--claim-id" && !options.claimId) options.claimId = cleanText(value);
    else if (flag === "--error-code" && !options.errorCode) options.errorCode = cleanText(value);
    else usage();
  }
  if (!EXECUTION_ID.test(options.executionId)
    || !slotSeen || !Number.isInteger(options.slot) || options.slot < 1 || options.slot > 4) usage();
  if (command === "complete-and-next" && !options.generatedPath) usage();
  if (command === "fail-and-next" && !ERROR_CODE.test(options.errorCode)) usage();
  if (["complete-and-next", "fail-and-next"].includes(command)
    && options.claimId && !/^[a-f0-9-]{36}$/u.test(options.claimId)) usage();
  return options;
};

const publicWorkerErrorCode = (error) => {
  const explicit = cleanText(error?.code).toUpperCase();
  if (/^[A-Z][A-Z0-9_]{0,63}$/u.test(explicit)) return explicit;
  const message = String(error?.message ?? "");
  if (/(?:claim 已变化|没有可失败的 claim|没有可恢复结果)/u.test(message)) {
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
