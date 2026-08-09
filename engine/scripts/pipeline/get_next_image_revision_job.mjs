import path from "node:path";

import { cleanText } from "../lib/pipeline_runtime.mjs";
import {
  claimImageRevisionJob,
  recoverImageRevisionClaim,
  requireResumeForActiveRevision,
} from "../lib/image-revision/claim-runtime.mjs";
import { REVISION_BATCH_ID_PATTERN } from "../lib/image-revision/constants.mjs";
import { selectImageRevisionJob } from "../lib/image-revision/job-selection.mjs";
import { getImageRevisionPaths } from "../lib/image-revision/paths.mjs";
import { readImageRevisionProgress } from "../lib/image-revision/progress-contracts.mjs";
import { readImageRevisionQueue } from "../lib/image-revision/queue-store.mjs";

const parseArguments = (args) => {
  if (!args.length) {
    throw new Error(
      "用法：node get_next_image_revision_job.mjs <项目根> [--batch-id <batchId>] [--resume]",
    );
  }
  const result = { skillRoot: path.resolve(args[0]), batchId: "", resume: false };
  for (let index = 1; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--resume" && !result.resume) {
      result.resume = true;
      continue;
    }
    if (argument === "--batch-id" && !result.batchId && index + 1 < args.length) {
      result.batchId = cleanText(args[index + 1]);
      index += 1;
      continue;
    }
    throw new Error(`无法识别的图片返修领取参数：${argument}`);
  }
  if (result.batchId && !REVISION_BATCH_ID_PATTERN.test(result.batchId)) {
    throw new Error(`返修 batchId 无效：${result.batchId}`);
  }
  return result;
};

const maybeFault = (point) => {
  if (
    process.env.NODE_ENV === "test" &&
    cleanText(process.env.KA_IMAGE_REVISION_TEST_FAULT) === point
  ) {
    process.exit(86);
  }
};

const print = (value) => console.log(JSON.stringify(value, null, 2));

const main = async () => {
  const options = parseArguments(process.argv.slice(2));
  const paths = getImageRevisionPaths(options.skillRoot);
  const queue = await readImageRevisionQueue(paths);
  let progress = await readImageRevisionProgress(paths);
  let recovery;
  if (options.resume) {
    recovery = await recoverImageRevisionClaim({
      paths,
      queue,
      progress,
      batchId: options.batchId,
    });
    if (!recovery.continue) {
      print({ done: false, resumed: true, job: recovery.job });
      return;
    }
    progress = recovery.progress;
  }

  const selection = selectImageRevisionJob({
    queue,
    progress,
    batchId: options.batchId,
  });
  if (selection.active) await requireResumeForActiveRevision(paths, selection.active);
  if (!selection.selected) {
    print({
      done: true,
      ...selection.summary,
      ...(recovery?.recovered ? { recovered: recovery.recovered } : {}),
    });
    return;
  }
  const job = await claimImageRevisionJob({
    paths,
    selected: selection.selected,
    maybeFault,
  });
  print({
    done: false,
    resumed: false,
    ...selection.summary,
    ...(recovery?.recovered ? { recovered: recovery.recovered } : {}),
    job,
  });
};

try {
  await main();
} catch (error) {
  if (["PIPELINE_LOCKED", "REVISION_RESUME_REQUIRED"].includes(error?.code)) {
    print({
      done: false,
      error: { code: error.code, message: error.message },
      lock: error.lock
        ? {
            kind: error.lock.kind,
            key: error.lock.key,
            batchId: error.lock.batchId,
            createdAt: error.lock.createdAt,
          }
        : null,
    });
    process.exitCode = 2;
  } else {
    throw error;
  }
}

