import path from "node:path";

import { readValidatedPngInfo, writeJsonAtomic } from "../pipeline_runtime.mjs";
import {
  IMAGEGEN_PROMPT_EVIDENCE_VERSION,
  readImagegenPromptEvidence,
} from "../imagegen-prompt-evidence.mjs";
import { recordImagegenFinalizationError } from "../imagegen-finalization-diagnostic.mjs";
import { recoverImagegenPersistenceArtifacts } from "../imagegen-persistence-recovery.mjs";
import { readImagegenPoolConfig } from "../imagegen-pool-config.mjs";
import { MAX_IMAGE_REVISION_ATTEMPTS } from "./constants.mjs";
import { assertRevisionOutputAbsent } from "./file-contracts.mjs";
import { getImageRevisionPaths, resolveRevisionOutputPath } from "./paths.mjs";
import { readImageRevisionProgress } from "./progress-contracts.mjs";
import { readImageRevisionQueue } from "./queue-store.mjs";
import { commitPooledRevisionArtifacts } from "./pooled-finalization.mjs";
import { claimPaths, findSlotClaim, withPoolTransaction } from "./pooled-worker-runtime.mjs";

const DERIVATION_CONCURRENCY = 4;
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
const isDerivation = (item) => ["derivation", "derivation_revision"].includes(item?.operation);

const recoveryPool = async ({ paths, item, fallbackConcurrency }) => {
  if (isDerivation(item)) {
    return {
      configuredConcurrency: DERIVATION_CONCURRENCY,
      poolStatePath: paths.derivationPoolStatePath,
      poolStateOptions: { preserveEffectiveOnIncrease: true },
    };
  }
  return {
    configuredConcurrency: (await readImagegenPoolConfig(
      paths.poolConfigPath,
      fallbackConcurrency,
    )).configuredConcurrency,
    poolStatePath: paths.poolStatePath,
    poolStateOptions: undefined,
  };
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
      const pool = await recoveryPool({ paths, item, fallbackConcurrency: concurrency });
      const artifacts = claimPaths(paths, claim.state.workerReceiptNonce);
      const stagedPath = path.join(artifacts.claimRoot, "generated-output.png");
      const [stagedSnapshot, evidence] = await Promise.all([
        readValidatedPngInfo(stagedPath),
        readImagegenPromptEvidence(artifacts.promptEvidencePath, { allowMissing: true }),
      ]);
      if (!stagedSnapshot || !evidence) return { recovered: null, state: { ...claim.state } };
      await commitPooledRevisionArtifacts({
        paths,
        item,
        state: claim.state,
        progress,
        staged: { path: stagedPath, snapshot: stagedSnapshot },
        evidence,
        configuredConcurrency: pool.configuredConcurrency,
        poolStatePath: pool.poolStatePath,
        poolStateOptions: pool.poolStateOptions,
      });
      return {
        recovered: { claimId: claim.state.workerReceiptNonce, assetName: item.assetName },
        state: claim.state,
      };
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
  for (const [imageId, snapshotState] of targets) {
    const item = itemsById.get(imageId);
    if (!item || item.batchId !== batchId) throw new Error("图库孤儿 claim 不属于目标批次");
    let prepared;
    try {
      prepared = await prepareRecoveryArtifacts({ paths, item, state: snapshotState });
    } catch (error) {
      if (!TRANSIENT_RECOVERY_ERROR_CODES.has(error?.code)) throw error;
      if (!expireTransient) {
        pending.push(imageId);
        continue;
      }
    }
    await withPoolTransaction({
      paths,
      executionId: `server-recovery-${batchId}`,
      slot: 0,
      operation: async () => {
        const progress = await readImageRevisionProgress(paths);
        const state = progress.items[imageId];
        if (state?.status === "completed"
          && state.finalizationToken === snapshotState.workerReceiptNonce) {
          if (!completed.includes(imageId)) completed.push(imageId);
          return;
        }
        if (state?.status !== "generating"
          || state.batchId !== batchId
          || state.workerReceiptNonce !== snapshotState.workerReceiptNonce) {
          throw new Error("图库恢复时 claim 身份已经变化，拒绝迟到结果");
        }
        if (prepared) {
          const pool = await recoveryPool({ paths, item, fallbackConcurrency: 3 });
          await commitPooledRevisionArtifacts({
            paths,
            item,
            state,
            progress,
            staged: { path: prepared.stagedPath, snapshot: prepared.stagedSnapshot },
            evidence: prepared.evidence,
            configuredConcurrency: pool.configuredConcurrency,
            poolStatePath: pool.poolStatePath,
            poolStateOptions: pool.poolStateOptions,
          });
          completed.push(imageId);
          return;
        }
        await assertRevisionOutputAbsent(paths, resolveRevisionOutputPath(paths, item.outputPath));
        const terminal = state.attempts >= MAX_IMAGE_REVISION_ATTEMPTS;
        const now = new Date().toISOString();
        progress.items[imageId] = {
          status: "failed",
          backend: "builtin",
          batchId: item.batchId,
          imageId: item.imageId,
          inputFingerprint: item.inputFingerprint,
          sourceSha256: item.sourceSha256,
          outputPath: item.outputPath,
          attempts: state.attempts,
          error: "IMAGEGEN_PERSISTENCE_RECOVERY_EXPIRED",
          updatedAt: now,
          retryable: !terminal,
          terminal,
          finalizationToken: state.workerReceiptNonce,
          workerReceiptNonce: state.workerReceiptNonce,
          promptEvidenceVersion: IMAGEGEN_PROMPT_EVIDENCE_VERSION,
        };
        await writeJsonAtomic(paths.progressPath, { ...progress, updatedAt: now });
        revoked.push(imageId);
      },
    });
  }
  return {
    revoked: Object.freeze(revoked),
    completed: Object.freeze(completed),
    pending: Object.freeze(pending),
    detected: targets.length,
  };
};
