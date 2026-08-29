import { lstat } from "node:fs/promises";
import path from "node:path";

import { readValidatedPngInfo, writeJsonAtomic } from "../pipeline_runtime.mjs";
import {
  IMAGEGEN_PROMPT_EVIDENCE_VERSION,
  readImagegenPromptEvidence,
} from "../imagegen-prompt-evidence.mjs";
import { recordImagegenFinalizationError } from "../imagegen-finalization-diagnostic.mjs";
import { recoverImagegenPersistenceArtifacts } from "../imagegen-persistence-recovery.mjs";
import { MAX_IMAGE_REVISION_ATTEMPTS } from "./constants.mjs";
import { assertRevisionOutputAbsent } from "./file-contracts.mjs";
import { getImageRevisionPaths, resolveRevisionOutputPath } from "./paths.mjs";
import { readImageRevisionProgress } from "./progress-contracts.mjs";
import { readImageRevisionQueue } from "./queue-store.mjs";
import { claimPaths, findSlotClaim, withPoolTransaction } from "./pooled-worker-runtime.mjs";

const TRANSIENT_RECOVERY_ERROR_CODES = new Set([
  "IMAGEGEN_EVIDENCE_NOT_FLUSHED",
  "IMAGEGEN_OUTPUT_NOT_FLUSHED",
  "ENOENT",
  "EBUSY",
  "EACCES",
  "EPERM",
  "EMFILE",
  "ENFILE",
]);
const PROTECTED_COMPLETION_PHASES = new Set(["image_recorded", "committing"]);

const recoveryPortRequired = (imageId) => {
  const error = new Error(
    `图库 claim ${imageId} 已观察到可恢复图片；必须由共享 RecoveryPort 完成正式落库`,
  );
  error.code = "IMAGEGEN_RECOVERY_PORT_REQUIRED";
  error.reasonCode = "IMAGEGEN_RECOVERY_PORT_REQUIRED";
  error.protectedRecovery = true;
  return error;
};

const regularFilePresent = async (filePath) => {
  try {
    return (await lstat(filePath)).isFile();
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
};

const protectedRecoveryArtifactPresent = async ({ paths, state }) => {
  if (PROTECTED_COMPLETION_PHASES.has(state?.completionPhase)) return true;
  const artifacts = claimPaths(paths, state.workerReceiptNonce);
  if (await regularFilePresent(path.join(artifacts.claimRoot, "generated-output.png"))) {
    return true;
  }
  return typeof state.generatedImagePath === "string"
    && await regularFilePresent(path.resolve(state.generatedImagePath));
};

export const recoverPooledImageRevisionClaim = async ({
  root, executionId, batchId, slot, concurrency, claimId: expectedClaimId = "",
}) => {
  const paths = getImageRevisionPaths(root);
  return withPoolTransaction({
    paths,
    executionId,
    slot,
    operation: async () => {
      const [queue, progress] = await Promise.all([
        readImageRevisionQueue(paths),
        readImageRevisionProgress(paths),
      ]);
      const claim = findSlotClaim(progress, executionId, slot);
      if (claim && expectedClaimId && claim.state.workerReceiptNonce !== expectedClaimId) {
        const prior = Object.entries(progress.items).find(([, state]) => (
          state?.status === "completed" && state.finalizationToken === expectedClaimId
        ));
        if (!prior) throw new Error("图库回写 claim 已变化，拒绝采用迟到的 ImageGen 结果");
        const item = queue.items.find((candidate) => candidate.imageId === prior[0]);
        if (!item) throw new Error("已完成图库 claim 不属于当前队列");
        return {
          recovered: { claimId: expectedClaimId, assetName: item.assetName },
          state: prior[1],
        };
      }
      if (!claim) {
        const prior = Object.entries(progress.items)
          .filter(([, state]) => state?.status === "completed"
            && state.workerExecutionId === executionId
            && state.workerSlot === slot
            && (!expectedClaimId || state.finalizationToken === expectedClaimId))
          .sort((left, right) => String(right[1].updatedAt).localeCompare(String(left[1].updatedAt)))[0];
        if (!prior) throw new Error(`图库槽位 ${slot} 没有可失败的 claim，也没有可恢复结果`);
        const item = queue.items.find((candidate) => candidate.imageId === prior[0]);
        if (!item) throw new Error("已完成图库 claim 不属于当前队列");
        return {
          recovered: { claimId: prior[1].finalizationToken, assetName: item.assetName },
          state: prior[1],
        };
      }
      const item = queue.items.find((candidate) => candidate.imageId === claim.imageId);
      if (!item || item.batchId !== batchId) throw new Error("图库恢复 claim 不属于当前批次");
      const artifacts = claimPaths(paths, claim.state.workerReceiptNonce);
      const stagedPath = path.join(artifacts.claimRoot, "generated-output.png");
      const [stagedSnapshot, evidence] = await Promise.all([
        readValidatedPngInfo(stagedPath),
        readImagegenPromptEvidence(artifacts.promptEvidencePath, { allowMissing: true }),
      ]);
      if (stagedSnapshot || await protectedRecoveryArtifactPresent({ paths, state: claim.state })) {
        throw recoveryPortRequired(item.imageId);
      }
      if (!evidence) return { recovered: null, state: { ...claim.state } };
      throw recoveryPortRequired(item.imageId);
    },
  });
};

const prepareRecoveryArtifacts = async ({ paths, item, state }) => {
  const artifacts = claimPaths(paths, state.workerReceiptNonce);
  let generatedPath = state.generatedImagePath ?? null;
  try {
    const recovered = await recoverImagegenPersistenceArtifacts({
      cacheRoot: paths.revisionCacheDir,
      claimRoot: artifacts.claimRoot,
      evidencePath: artifacts.promptEvidencePath,
      generatedImagePath: generatedPath,
      expectedPrompt: item.effectivePrompt,
      claimedAt: state.claimedAt,
      claimType: "revision",
      claimId: item.imageId,
      nonce: state.workerReceiptNonce,
      searchSessionLogs: false,
    });
    generatedPath = recovered.generatedPath;
    return recovered;
  } catch (error) {
    await recordImagegenFinalizationError({
      claimRoot: artifacts.claimRoot,
      phase: "server_recovery",
      error,
      retryCount: Math.max(0, state.attempts - 1),
      generatedImagePath: generatedPath,
      evidencePath: artifacts.promptEvidencePath,
      committing: false,
    }).catch(() => undefined);
    throw error;
  }
};

export const recoverPooledImageRevisionBatch = async ({
  root,
  batchId,
  expireTransient = false,
}) => {
  const paths = getImageRevisionPaths(root);
  const [queue, initialProgress] = await Promise.all([
    readImageRevisionQueue(paths),
    readImageRevisionProgress(paths),
  ]);
  const itemsById = new Map(queue.items.map((item) => [item.imageId, item]));
  const targets = Object.entries(initialProgress.items).filter(([, state]) => (
    state?.status === "generating" && state.batchId === batchId
  ));
  const revoked = [];
  const completed = [];
  const pending = [];
  const publicationRequired = [];
  const observations = [];
  for (const [imageId, snapshotState] of targets) {
    const item = itemsById.get(imageId);
    if (!item || item.batchId !== batchId) throw new Error("图库孤儿 claim 不属于目标批次");
    if (await protectedRecoveryArtifactPresent({ paths, state: snapshotState })) {
      observations.push({ imageId, item, snapshotState, protected: true, transient: null });
      continue;
    }
    let prepared;
    let transient = null;
    try {
      prepared = await prepareRecoveryArtifacts({ paths, item, state: snapshotState });
    } catch (error) {
      if (!TRANSIENT_RECOVERY_ERROR_CODES.has(error?.code)) throw error;
      transient = error;
    }
    const protectedResult = Boolean(prepared)
      || await protectedRecoveryArtifactPresent({ paths, state: snapshotState });
    observations.push({
      imageId,
      item,
      snapshotState,
      protected: protectedResult,
      transient,
    });
  }

  for (const observation of observations) {
    if (observation.protected) {
      publicationRequired.push(observation.imageId);
      pending.push(observation.imageId);
    } else if (observation.transient && !expireTransient) {
      pending.push(observation.imageId);
    }
  }

  const revocable = observations.filter((observation) => (
    !observation.protected && observation.transient && expireTransient
  ));
  if (revocable.length > 0) {
    await withPoolTransaction({
      paths,
      executionId: `server-recovery-${batchId}`,
      slot: 0,
      operation: async () => {
        const progress = await readImageRevisionProgress(paths);
        const current = [];
        for (const observation of revocable) {
          const state = progress.items[observation.imageId];
          if (state?.status === "completed"
            && state.finalizationToken === observation.snapshotState.workerReceiptNonce) {
            if (!completed.includes(observation.imageId)) completed.push(observation.imageId);
            continue;
          }
          if (state?.status !== "generating"
            || state.batchId !== batchId
            || state.workerReceiptNonce !== observation.snapshotState.workerReceiptNonce) {
            throw new Error("图库恢复时 claim 身份已经变化，拒绝迟到结果");
          }
          if (await protectedRecoveryArtifactPresent({ paths, state })) {
            throw recoveryPortRequired(observation.imageId);
          }
          await assertRevisionOutputAbsent(
            paths,
            resolveRevisionOutputPath(paths, observation.item.outputPath),
          );
          current.push({ observation, state });
        }
        if (current.length === 0) return;
        const now = new Date().toISOString();
        for (const { observation, state } of current) {
          const terminal = state.attempts >= MAX_IMAGE_REVISION_ATTEMPTS;
          progress.items[observation.imageId] = {
            status: "failed",
            backend: "builtin",
            batchId: observation.item.batchId,
            imageId: observation.item.imageId,
            inputFingerprint: observation.item.inputFingerprint,
            sourceSha256: observation.item.sourceSha256,
            outputPath: observation.item.outputPath,
            attempts: state.attempts,
            error: "IMAGEGEN_PERSISTENCE_RECOVERY_EXPIRED",
            updatedAt: now,
            retryable: !terminal,
            terminal,
            finalizationToken: state.workerReceiptNonce,
            workerReceiptNonce: state.workerReceiptNonce,
            promptEvidenceVersion: IMAGEGEN_PROMPT_EVIDENCE_VERSION,
          };
          revoked.push(observation.imageId);
        }
        await writeJsonAtomic(paths.progressPath, { ...progress, updatedAt: now });
      },
    });
  }
  return {
    revoked: Object.freeze(revoked),
    completed: Object.freeze(completed),
    pending: Object.freeze(pending),
    publicationRequired: Object.freeze(publicationRequired),
    detected: targets.length,
  };
};
