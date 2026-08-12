import { isObject } from "../pipeline_runtime.mjs";
import {
  IMAGEGEN_PROMPT_EVIDENCE_KIND,
  IMAGEGEN_PROMPT_EVIDENCE_VERSION,
  readImagegenPromptEvidence,
  removeImagegenPromptEvidence,
} from "../imagegen-prompt-evidence.mjs";
import {
  imageGenerationPromptEvidenceRelativePath,
  readImageGenerationWorkerReceipt,
  removeImageGenerationWorkerReceipt,
} from "./worker-receipt.mjs";

export const makeImageGenerationPromptEvidenceDescriptor = ({
  item,
  state,
  receiptPaths,
}) => (
  state?.promptEvidenceVersion === IMAGEGEN_PROMPT_EVIDENCE_VERSION
    ? {
        version: IMAGEGEN_PROMPT_EVIDENCE_VERSION,
        kind: IMAGEGEN_PROMPT_EVIDENCE_KIND,
        claimType: "generation",
        claimId: item.key,
        path: receiptPaths.promptEvidencePath,
        relativePath: imageGenerationPromptEvidenceRelativePath(receiptPaths),
      }
    : null
);

export const removeTerminalImageGenerationWorkerArtifacts = async ({
  progress,
  receiptPaths,
}) => {
  const [receipt, evidence] = await Promise.all([
    readImageGenerationWorkerReceipt(receiptPaths, { allowMissing: true }),
    readImagegenPromptEvidence(receiptPaths.promptEvidencePath, { allowMissing: true }),
  ]);
  if (!receipt && !evidence) return false;
  const claimId = receipt?.key ?? evidence?.claimId;
  const terminal = progress?.items?.[claimId];
  if (
    !isObject(terminal) ||
    !["completed", "failed"].includes(terminal.status) ||
    terminal.backend !== "builtin" ||
    (receipt && (
      terminal.workerReceiptNonce !== receipt.nonce ||
      terminal.outputPath !== receipt.outputPath
    )) ||
    (evidence && (
      evidence.claimType !== "generation" ||
      evidence.claimId !== claimId ||
      terminal.workerReceiptNonce !== evidence.nonce
    ))
  ) {
    throw new Error("检测到没有对应内置出图终态的 worker 工件，禁止自动清理");
  }
  await Promise.all([
    receipt ? removeImageGenerationWorkerReceipt(receiptPaths) : false,
    evidence ? removeImagegenPromptEvidence({
      evidenceRoot: receiptPaths.workerCacheDir,
      evidencePath: receiptPaths.promptEvidencePath,
    }) : false,
  ]);
  return true;
};
