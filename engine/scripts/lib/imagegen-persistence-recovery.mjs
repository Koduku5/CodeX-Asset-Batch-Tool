import path from "node:path";

import { readValidatedPngInfo } from "./pipeline_runtime.mjs";
import {
  collectImagegenPromptEvidence,
  findImagegenOutputByPrompt,
  readImagegenPromptEvidence,
  writeImagegenPromptEvidence,
} from "./imagegen-prompt-evidence.mjs";
import { stageImagegenOutput } from "./imagegen-output-staging.mjs";

export const IMAGEGEN_RECOVERY_DELAYS_MS = Object.freeze([
  2_000,
  5_000,
  10_000,
  20_000,
  30_000,
  60_000,
  90_000,
  90_000,
]);
export const IMAGEGEN_MAX_RECOVERY_MS = 5 * 60_000;

export const nextImagegenRecoveryDelay = (attempt) => (
  IMAGEGEN_RECOVERY_DELAYS_MS[
    Math.min(IMAGEGEN_RECOVERY_DELAYS_MS.length - 1, Math.max(0, attempt - 1))
  ]
);

export const imagegenRecoveryExpired = ({ startedAt, attempt, now = new Date() }) => {
  const started = Date.parse(startedAt);
  if (!Number.isFinite(started)) throw new Error("ImageGen 恢复开始时间无效");
  return now.getTime() - started >= IMAGEGEN_MAX_RECOVERY_MS
    || attempt > IMAGEGEN_RECOVERY_DELAYS_MS.length;
};

/**
 * Recover the immutable PNG/prompt-evidence pair shared by ordinary generation
 * and all Gallery operations. Callers retain their own queue, output, receipt,
 * and version-chain commit adapters.
 */
export const recoverImagegenPersistenceArtifacts = async ({
  cacheRoot,
  claimRoot,
  evidencePath,
  generatedImagePath = null,
  expectedPrompt,
  claimedAt,
  claimType,
  claimId,
  nonce,
  searchSessionLogs = true,
}) => {
  const stagedPath = path.join(claimRoot, "generated-output.png");
  let [stagedSnapshot, evidence] = await Promise.all([
    readValidatedPngInfo(stagedPath),
    readImagegenPromptEvidence(evidencePath, { allowMissing: true }),
  ]);
  let generatedPath = generatedImagePath ? path.resolve(generatedImagePath) : null;

  if ((!stagedSnapshot || !evidence) && !generatedPath && searchSessionLogs) {
    generatedPath = await findImagegenOutputByPrompt({ expectedPrompt, claimedAt });
  }
  if (!stagedSnapshot && generatedPath) {
    const staged = await stageImagegenOutput({
      cacheRoot,
      claimRoot,
      generatedPath,
    });
    stagedSnapshot = staged.snapshot;
  }
  if (!evidence && generatedPath) {
    evidence = await collectImagegenPromptEvidence({
      generatedImagePath: generatedPath,
      claimType,
      claimId,
      nonce,
      expectedPrompt,
    });
    await writeImagegenPromptEvidence({
      evidenceRoot: claimRoot,
      evidencePath,
      evidence,
    });
  }
  if (!stagedSnapshot || !evidence) {
    const error = new Error("ImageGen 输出或 Prompt 证据尚未齐全");
    error.code = "IMAGEGEN_EVIDENCE_NOT_FLUSHED";
    throw error;
  }
  return Object.freeze({
    stagedPath,
    stagedSnapshot,
    evidence,
    generatedPath,
  });
};
