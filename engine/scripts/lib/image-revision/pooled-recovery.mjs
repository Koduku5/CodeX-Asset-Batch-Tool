import path from "node:path";

import { readValidatedPngInfo, writeJsonAtomic } from "../pipeline_runtime.mjs";
import {
  IMAGEGEN_PROMPT_EVIDENCE_VERSION,
  readImagegenPromptEvidence,
} from "../imagegen-prompt-evidence.mjs";
import { readImagegenPoolConfig } from "../imagegen-pool-config.mjs";
import { MAX_IMAGE_REVISION_ATTEMPTS } from "./constants.mjs";
import { assertRevisionOutputAbsent } from "./file-contracts.mjs";
import { getImageRevisionPaths, resolveRevisionOutputPath } from "./paths.mjs";
import { readImageRevisionProgress } from "./progress-contracts.mjs";
import { readImageRevisionQueue } from "./queue-store.mjs";
import { commitPooledRevisionArtifacts } from "./pooled-finalization.mjs";
import { claimPaths, findSlotClaim, withPoolTransaction } from "./pooled-worker-runtime.mjs";

const DERIVATION_CONCURRENCY = 2;
const isDerivation = (item) => ["derivation", "derivation_revision"].includes(item?.operation);

const recoveryPool = async ({ paths, item, fallbackConcurrency }) => {
  if (isDerivation(item)) {
    return {
      configuredConcurrency: DERIVATION_CONCURRENCY,
      poolStatePath: paths.derivationPoolStatePath,
    };
  }
  return {
    configuredConcurrency: (await readImagegenPoolConfig(
      paths.poolConfigPath,
      fallbackConcurrency,
    )).configuredConcurrency,
    poolStatePath: paths.poolStatePath,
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
      });
      return {
        recovered: { claimId: claim.state.workerReceiptNonce, assetName: item.assetName },
        state: claim.state,
      };
    },
  });
};

export const recoverPooledImageRevisionBatch = async ({ root, batchId }) => {
  const paths = getImageRevisionPaths(root);
  return withPoolTransaction({
    paths,
    executionId: `server-recovery-${batchId}`,
    slot: 0,
    operation: async () => {
      const [queue, progress] = await Promise.all([
        readImageRevisionQueue(paths),
        readImageRevisionProgress(paths),
      ]);
      const itemsById = new Map(queue.items.map((item) => [item.imageId, item]));
      const revoked = [];
      const completed = [];
      const now = new Date().toISOString();
      for (const [imageId, state] of Object.entries(progress.items)) {
        if (state?.status !== "generating" || state.batchId !== batchId) continue;
        const item = itemsById.get(imageId);
        if (!item || item.batchId !== batchId) throw new Error("图库孤儿 claim 不属于目标批次");
        const pool = await recoveryPool({ paths, item, fallbackConcurrency: 3 });
        const artifacts = claimPaths(paths, state.workerReceiptNonce);
        const stagedPath = path.join(artifacts.claimRoot, "generated-output.png");
        const [stagedSnapshot, evidence] = await Promise.all([
          readValidatedPngInfo(stagedPath),
          readImagegenPromptEvidence(artifacts.promptEvidencePath, { allowMissing: true }),
        ]);
        if (stagedSnapshot && evidence) {
          await commitPooledRevisionArtifacts({
            paths,
            item,
            state,
            progress,
            staged: { path: stagedPath, snapshot: stagedSnapshot },
            evidence,
            configuredConcurrency: pool.configuredConcurrency,
            poolStatePath: pool.poolStatePath,
          });
          completed.push(imageId);
          continue;
        }
        await assertRevisionOutputAbsent(paths, resolveRevisionOutputPath(paths, item.outputPath));
        const terminal = state.attempts >= MAX_IMAGE_REVISION_ATTEMPTS;
        progress.items[imageId] = {
          status: "failed",
          backend: "builtin",
          batchId: item.batchId,
          imageId: item.imageId,
          inputFingerprint: item.inputFingerprint,
          sourceSha256: item.sourceSha256,
          outputPath: item.outputPath,
          attempts: state.attempts,
          error: "IMAGEGEN_WORKER_ORPHANED",
          updatedAt: now,
          retryable: !terminal,
          terminal,
          finalizationToken: state.workerReceiptNonce,
          workerReceiptNonce: state.workerReceiptNonce,
          promptEvidenceVersion: IMAGEGEN_PROMPT_EVIDENCE_VERSION,
        };
        revoked.push(imageId);
      }
      if (revoked.length) await writeJsonAtomic(paths.progressPath, { ...progress, updatedAt: now });
      return {
        revoked: Object.freeze(revoked),
        completed: Object.freeze(completed),
      };
    },
  });
};
