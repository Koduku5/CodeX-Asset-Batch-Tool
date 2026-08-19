import path from "node:path";

import {
  IMAGEGEN_PROMPT_EVIDENCE_VERSION,
  collectImagegenPromptEvidence,
  writeImagegenPromptEvidence,
} from "../lib/imagegen-prompt-evidence.mjs";
import { getImageGenerationReceiptPaths } from "../lib/image-job/worker-receipt.mjs";
import { getImageRevisionPaths } from "../lib/image-revision/paths.mjs";
import { readImageRevisionProgress } from "../lib/image-revision/progress-contracts.mjs";
import { readImageRevisionQueue } from "../lib/image-revision/queue-store.mjs";
import { cleanText, readJsonFile } from "../lib/pipeline_runtime.mjs";
import { resolveScreenplayCacheRoot } from "../lib/screenplay-storage-layout.mjs";
import { screenplayStoragePaths } from "../lib/project-storage-layout.mjs";

const args = process.argv.slice(2);
if (
  args.length !== 4 ||
  !cleanText(args[0]) ||
  !["generation", "revision"].includes(args[1]) ||
  !cleanText(args[2]) ||
  !cleanText(args[3])
) {
  throw new Error(
    "用法：node record_imagegen_prompt_evidence.mjs <项目根> <generation|revision> <任务Key|imageId> <ImageGen返回图片路径>",
  );
}

const [skillRootArg, claimType, claimId, generatedImageArg] = args;
const skillRoot = path.resolve(skillRootArg);

const resolveClaim = async () => {
  if (claimType === "generation") {
const cacheDir = await resolveScreenplayCacheRoot(skillRoot);
const storage = screenplayStoragePaths(cacheDir);
    const [queue, progress] = await Promise.all([
      readJsonFile(storage.imageQueue, { label: "出图队列", retries: 2 }),
      readJsonFile(storage.imageProgress, { label: "出图进度", retries: 2 }),
    ]);
    const item = queue?.items?.find((candidate) => candidate?.key === claimId);
    const state = progress?.items?.[claimId];
    if (
      !item ||
      state?.status !== "generating" ||
      state?.backend !== "builtin" ||
      state?.outputPath !== item.outputPath ||
      state?.promptEvidenceVersion !== IMAGEGEN_PROMPT_EVIDENCE_VERSION
    ) {
      throw new Error(`普通出图任务不属于启用实际提示词证据的活动 claim：${claimId}`);
    }
    const paths = getImageGenerationReceiptPaths(skillRoot, cacheDir, {
      nonce: state.workerReceiptNonce,
    });
    return {
      nonce: state.workerReceiptNonce,
      evidenceRoot: paths.workerCacheDir,
      evidencePath: paths.promptEvidencePath,
    };
  }

  const paths = getImageRevisionPaths(skillRoot);
  const [queue, progress] = await Promise.all([
    readImageRevisionQueue(paths),
    readImageRevisionProgress(paths),
  ]);
  const item = queue.items.find((candidate) => candidate.imageId === claimId);
  const state = progress.items[claimId];
  if (
    !item ||
    state?.status !== "generating" ||
    state?.backend !== "builtin" ||
    state?.outputPath !== item.outputPath ||
    state?.promptEvidenceVersion !== IMAGEGEN_PROMPT_EVIDENCE_VERSION
  ) {
    throw new Error(`图片返修任务不属于启用实际提示词证据的活动 claim：${claimId}`);
  }
  return {
    nonce: state.workerReceiptNonce,
    evidenceRoot: paths.revisionCacheDir,
    evidencePath: paths.promptEvidencePath,
  };
};

const claim = await resolveClaim();
const evidence = await collectImagegenPromptEvidence({
  generatedImagePath: path.resolve(generatedImageArg),
  claimType,
  claimId,
  nonce: claim.nonce,
});
const written = await writeImagegenPromptEvidence({
  evidenceRoot: claim.evidenceRoot,
  evidencePath: claim.evidencePath,
  evidence,
});

console.log(JSON.stringify({
  recorded: true,
  reused: written.reused,
  claimType,
  claimId,
  sessionId: evidence.sessionId,
  callId: evidence.callId,
  imageSha256: evidence.savedImageSha256,
}, null, 2));
