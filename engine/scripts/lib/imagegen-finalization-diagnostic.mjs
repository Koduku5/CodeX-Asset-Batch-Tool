import fs from "node:fs/promises";
import path from "node:path";

import { assertSafeOutputPath, cleanText, writeJsonAtomic } from "./pipeline_runtime.mjs";

const existsAsFile = async (filePath) => {
  try {
    const info = await fs.lstat(filePath);
    return info.isFile() && !info.isSymbolicLink();
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
};

const boundedCode = (error) => {
  const code = cleanText(error?.code).toUpperCase();
  return /^[A-Z][A-Z0-9_]{0,63}$/u.test(code) ? code : "FINALIZATION_FAILED";
};

export const recordImagegenFinalizationError = async ({
  claimRoot,
  phase,
  error,
  retryCount = 0,
  generatedImagePath = "",
  stagedPath = path.join(claimRoot, "generated-output.png"),
  evidencePath = path.join(claimRoot, "prompt-evidence.json"),
  committing = false,
}) => {
  const root = path.resolve(claimRoot);
  await fs.mkdir(root, { recursive: true });
  const target = path.join(root, "finalization-error.json");
  await assertSafeOutputPath(root, target);
  const [generatedImagePresent, stagedOutputPresent, promptEvidencePresent] = await Promise.all([
    generatedImagePath ? existsAsFile(generatedImagePath).catch(() => false) : false,
    existsAsFile(stagedPath).catch(() => false),
    existsAsFile(evidencePath).catch(() => false),
  ]);
  await writeJsonAtomic(target, {
    version: 1,
    recordedAt: new Date().toISOString(),
    phase: cleanText(phase).slice(0, 48) || "unknown",
    code: boundedCode(error),
    retryCount: Number.isSafeInteger(retryCount) && retryCount >= 0 ? retryCount : 0,
    state: {
      generatedImagePresent,
      stagedOutputPresent,
      promptEvidencePresent,
      committing: committing === true,
    },
  });
};
