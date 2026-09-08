import {
  cleanText,
  isObject,
  readJsonFile,
  writeJsonAtomic,
} from "../pipeline_runtime.mjs";
import {
  IMAGE_ID_PATTERN,
  IMAGE_REVISION_PROGRESS_VERSION,
  MAX_IMAGE_REVISION_ATTEMPTS,
  REVISION_BATCH_ID_PATTERN,
  SHA256_PATTERN,
  isIsoDateTime,
} from "./constants.mjs";
import { WORKER_RECEIPT_NONCE_PATTERN } from "./receipt-contracts.mjs";
import { IMAGEGEN_PROMPT_EVIDENCE_VERSION } from "../imagegen-prompt-evidence.mjs";
import { ensureImageRevisionCache, toPosixRelativePath } from "./paths.mjs";
import { validateApiRevisionProgress } from './api-progress-contract.mjs';

export const IMAGE_REVISION_PROGRESS_KIND = "image-revision-progress";
export const ACTIVE_REVISION_STATUSES = Object.freeze(["claim_pending", "generating"]);
export const TERMINAL_REVISION_STATUSES = Object.freeze(["completed", "failed"]);

export const makeEmptyImageRevisionProgress = () => ({
  version: IMAGE_REVISION_PROGRESS_VERSION,
  kind: IMAGE_REVISION_PROGRESS_KIND,
  updatedAt: new Date(0).toISOString(),
  items: {},
});

const validAttempts = (value) =>
  Number.isInteger(value) && value >= 0 && value <= MAX_IMAGE_REVISION_ATTEMPTS;

const validateCommonState = (state, imageId) => {
  if (
    !isObject(state) ||
    ![...ACTIVE_REVISION_STATUSES, ...TERMINAL_REVISION_STATUSES].includes(state.status) ||
    state.imageId !== imageId ||
    !IMAGE_ID_PATTERN.test(imageId) ||
    !REVISION_BATCH_ID_PATTERN.test(state.batchId) ||
    !SHA256_PATTERN.test(state.inputFingerprint) ||
    !SHA256_PATTERN.test(state.sourceSha256) ||
    !validAttempts(state.attempts) ||
    !isIsoDateTime(state.updatedAt)
  ) {
    throw new Error(`图片返修进度项无效：${imageId}`);
  }
  toPosixRelativePath(state.outputPath, "返修进度输出路径");
};

export const validateImageRevisionProgressState = (state, imageId) => {
  validateCommonState(state, imageId);
  if (state.backend === 'api') return validateApiRevisionProgress(state);
  if (state.status === "claim_pending") {
    if (!cleanText(state.claimToken) || !(state.previousState === null || isObject(state.previousState))) {
      throw new Error(`图片返修 claim_pending 状态无效：${imageId}`);
    }
  } else if (state.status === "generating") {
    if (
      state.backend !== "builtin" ||
      state.attempts < 1 ||
      !WORKER_RECEIPT_NONCE_PATTERN.test(state.workerReceiptNonce) ||
      !isObject(state.outputBaseline) ||
      Object.keys(state.outputBaseline).length !== 1 ||
      state.outputBaseline.exists !== false ||
      !isIsoDateTime(state.claimedAt) ||
      (Object.hasOwn(state, "promptEvidenceVersion") &&
        state.promptEvidenceVersion !== IMAGEGEN_PROMPT_EVIDENCE_VERSION) ||
      !isObject(state.sourceSnapshot) ||
      state.sourceSnapshot.sha256 !== state.sourceSha256 ||
      !Number.isSafeInteger(state.sourceSnapshot.size) ||
      state.sourceSnapshot.size <= 0 ||
      !Number.isInteger(state.sourceSnapshot.width) ||
      state.sourceSnapshot.width <= 0 ||
      !Number.isInteger(state.sourceSnapshot.height) ||
      state.sourceSnapshot.height <= 0
    ) {
      throw new Error(`图片返修 generating 状态无效：${imageId}`);
    }
  } else if (state.status === "completed") {
    if (
      state.backend !== "builtin" ||
      Object.hasOwn(state, "usedPrompt") ||
      (Object.hasOwn(state, "workerReceiptNonce") &&
        !WORKER_RECEIPT_NONCE_PATTERN.test(state.workerReceiptNonce)) ||
      (Object.hasOwn(state, "promptEvidenceVersion") &&
        state.promptEvidenceVersion !== IMAGEGEN_PROMPT_EVIDENCE_VERSION) ||
      !isObject(state.file) ||
      !SHA256_PATTERN.test(state.file.sha256) ||
      !Number.isSafeInteger(state.file.size) ||
      state.file.size <= 0 ||
      !Number.isInteger(state.file.width) ||
      state.file.width <= 0 ||
      !Number.isInteger(state.file.height) ||
      state.file.height <= 0 ||
      !isIsoDateTime(state.completedAt) ||
      !cleanText(state.finalizationToken) ||
      !cleanText(state.galleryReceiptPath)
    ) {
      throw new Error(`图片返修 completed 状态无效：${imageId}`);
    }
  } else if (
    !cleanText(state.error) ||
    (Object.hasOwn(state, "workerReceiptNonce") &&
      !WORKER_RECEIPT_NONCE_PATTERN.test(state.workerReceiptNonce)) ||
    (Object.hasOwn(state, "promptEvidenceVersion") &&
      state.promptEvidenceVersion !== IMAGEGEN_PROMPT_EVIDENCE_VERSION) ||
    typeof state.retryable !== "boolean" ||
    typeof state.terminal !== "boolean" ||
    state.retryable === state.terminal ||
    !cleanText(state.finalizationToken)
  ) {
    throw new Error(`图片返修 failed 状态无效：${imageId}`);
  }
  return state;
};

export const validateImageRevisionProgress = (value) => {
  if (
    !isObject(value) ||
    value.version !== IMAGE_REVISION_PROGRESS_VERSION ||
    value.kind !== IMAGE_REVISION_PROGRESS_KIND ||
    !isIsoDateTime(value.updatedAt) ||
    !isObject(value.items)
  ) {
    throw new Error("图片返修进度结构无效");
  }
  for (const [imageId, state] of Object.entries(value.items)) {
    validateImageRevisionProgressState(state, imageId);
  }
  return value;
};

export const readImageRevisionProgress = async (paths) => {
  await ensureImageRevisionCache(paths);
  const raw = await readJsonFile(paths.progressPath, {
    fallback: makeEmptyImageRevisionProgress(),
    label: "图片返修进度",
    retries: 2,
  });
  return validateImageRevisionProgress(raw);
};

export const writeImageRevisionProgress = async (paths, progress) => {
  await ensureImageRevisionCache(paths);
  progress.version = IMAGE_REVISION_PROGRESS_VERSION;
  progress.kind = IMAGE_REVISION_PROGRESS_KIND;
  progress.updatedAt = new Date().toISOString();
  validateImageRevisionProgress(progress);
  await writeJsonAtomic(paths.progressPath, progress);
  return progress;
};

export const assertProgressMatchesQueueItem = (state, item) => {
  if (!state) return;
  if (
    state.imageId !== item.imageId ||
    state.batchId !== item.batchId ||
    state.inputFingerprint !== item.inputFingerprint ||
    state.sourceSha256 !== item.sourceSha256 ||
    state.outputPath !== item.outputPath
    || ((state.backend === 'api' || item.executionSnapshot?.backend === 'api')
      && (state.backend !== 'api' || item.executionSnapshot?.backend !== 'api'
        || state.configurationId !== item.executionSnapshot.configurationId))
  ) {
    throw new Error(`返修队列项已变化，禁止覆盖旧进度：${item.imageId}`);
  }
};
