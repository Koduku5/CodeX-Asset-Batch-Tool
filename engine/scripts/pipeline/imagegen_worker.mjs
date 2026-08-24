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

if (process.argv[3] === "gallery") {
  const { runGalleryImagegenWorker } = await import("../lib/image-revision/pooled-worker-cli.mjs");
  await runGalleryImagegenWorker(process.argv.slice(2));
} else {
  const result = await runImageGenerationWorkerCommand(parse(process.argv.slice(2)));
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}
