import path from "node:path";

import {
  cleanText,
  readValidatedPngInfo,
  writeJsonAtomic,
} from "../pipeline_runtime.mjs";
import {
  IMAGEGEN_PROMPT_EVIDENCE_VERSION,
  collectImagegenPromptEvidence,
  readImagegenPromptEvidence,
  writeImagegenPromptEvidence,
} from "../imagegen-prompt-evidence.mjs";
import { recordImagegenPoolFailure } from "../imagegen-pool-state.mjs";
import { stageImagegenOutput } from "../imagegen-output-staging.mjs";
import { recordImagegenFinalizationError } from "../imagegen-finalization-diagnostic.mjs";
import { MAX_IMAGE_REVISION_ATTEMPTS } from "./constants.mjs";
import { readImageRevisionProgress } from "./progress-contracts.mjs";
import { getImageRevisionPaths } from "./paths.mjs";
import { readImageRevisionQueue } from "./queue-store.mjs";
import { commitPooledRevisionArtifacts } from "./pooled-finalization.mjs";
import {
  claimPaths,
  findSlotClaim,
  withPoolTransaction,
} from "./pooled-worker-runtime.mjs";

export const createPooledImageRevisionSettlement = ({
  laneRuntime,
  canonicalLane,
  normalizeRequiredClaimFence,
  assertStoredClaimFence,
  claimResultIdentity,
}) => {
  const findCompletedRevisionClaim = ({ progress, expectedFence }) => {
    const matches = Object.entries(progress.items)
      .filter(([, state]) => (
        state?.status === "completed"
        && state.workerClaimFence?.claimId === expectedFence.claimId
      ));
    for (const [, state] of matches) assertStoredClaimFence(expectedFence, state);
    if (matches.length > 1) {
      throw new Error("图库存在多个相同 ClaimFenceV1 的已完成结果");
    }
    return matches[0] ?? null;
  };

  /**
   * Recover exactly one caller-authorized gallery claim.
   *
   * The expected fence is normalized before entering the transaction and is
   * compared with the independently persisted fence before any result is
   * adopted. No identity is inferred from the active progress record.
   */
  const recoverPooledImageRevisionClaimInternal = async (
    options,
    { recordPoolFeedback = true } = {},
  ) => {
    const normalized = requireExactSettlementClaim(options);
    const {
      root, executionId, batchId, slot, concurrency, claimFence: expectedFence,
    } = normalized;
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
        if (!claim || claim.state?.workerClaimFence?.claimId !== expectedFence.claimId) {
          const prior = findCompletedRevisionClaim({ progress, expectedFence });
          if (!prior) {
            if (claim) assertStoredClaimFence(expectedFence, claim.state);
            throw new Error(`图库槽位 ${slot} 没有可恢复的精确 claim`);
          }
          const item = queue.items.find((candidate) => candidate.imageId === prior[0]);
          if (!item || item.batchId !== batchId) throw new Error("已完成图库 claim 不属于当前批次");
          const selectedLane = await laneRuntime({
            paths,
            queue,
            batchId: item.batchId,
            fallbackConcurrency: concurrency,
          });
          normalizeRequiredClaimFence(normalized, canonicalLane(selectedLane.lane));
          return {
            recovered: { ...claimResultIdentity(prior[1]), assetName: item.assetName },
            state: { ...prior[1] },
          };
        }

        assertStoredClaimFence(expectedFence, claim.state);
        const item = queue.items.find((candidate) => candidate.imageId === claim.imageId);
        if (!item || item.batchId !== batchId) throw new Error("图库恢复 claim 不属于当前批次");
        const selectedLane = await laneRuntime({
          paths,
          queue,
          batchId: item.batchId,
          fallbackConcurrency: concurrency,
        });
        normalizeRequiredClaimFence(normalized, canonicalLane(selectedLane.lane));
        const artifacts = claimPaths(paths, claim.state.workerReceiptNonce);
        const stagedPath = path.join(artifacts.claimRoot, "generated-output.png");
        const [stagedSnapshot, evidence] = await Promise.all([
          readValidatedPngInfo(stagedPath),
          readImagegenPromptEvidence(artifacts.promptEvidencePath, { allowMissing: true }),
        ]);
        if (!stagedSnapshot || !evidence) {
          return { recovered: null, state: { ...claim.state } };
        }
        if (options.verifyFenceInTransaction !== null
          && options.verifyFenceInTransaction !== undefined) {
          if (typeof options.verifyFenceInTransaction !== "function") {
            throw new TypeError("verifyFenceInTransaction must be a function");
          }
          await options.verifyFenceInTransaction();
        }
        await commitPooledRevisionArtifacts({
          paths,
          item,
          state: claim.state,
          progress,
          staged: { path: stagedPath, snapshot: stagedSnapshot },
          evidence,
          configuredConcurrency: selectedLane.configuredConcurrency,
          poolStatePath: selectedLane.poolStatePath,
          poolStateOptions: selectedLane.poolStateOptions,
          recordPoolFeedback,
        });
        progress.items[item.imageId] = {
          ...progress.items[item.imageId],
          workerClaimId: expectedFence.claimId,
          workerClaimFence: expectedFence,
        };
        await writeJsonAtomic(paths.progressPath, {
          ...progress,
          updatedAt: progress.items[item.imageId].updatedAt,
        });
        return {
          recovered: { ...claimResultIdentity(claim.state), assetName: item.assetName },
          state: { ...claim.state },
        };
      },
    });
  };

  const requireExactSettlementClaim = (options) => {
    if (!options || typeof options !== "object" || Array.isArray(options)) {
      throw new TypeError("图库 pooled-worker 结算必须携带完整 ClaimFenceV1");
    }
    return { ...options, claimFence: normalizeRequiredClaimFence(options) };
  };

  const persistGeneratedPath = async (options) => {
    const { root, executionId, slot, generatedPath } = options;
    const expectedFence = normalizeRequiredClaimFence(options);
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
        if (!claim) throw new Error(`图库槽位 ${slot} 没有可完成的 claim`);
        const item = queue.items.find((candidate) => candidate.imageId === claim.imageId);
        if (!item) throw new Error("图库 claim 不属于当前队列");
        const selectedLane = await laneRuntime({
          paths,
          queue,
          batchId: item.batchId,
          fallbackConcurrency: options.concurrency,
        });
        normalizeRequiredClaimFence(options, canonicalLane(selectedLane.lane));
        assertStoredClaimFence(expectedFence, claim.state);
        if (claim.state.generatedImagePath
          && path.resolve(claim.state.generatedImagePath) !== generatedPath) {
          throw new Error("当前图库 claim 已绑定另一份 ImageGen 输出");
        }
        claim.state.generatedImagePath = generatedPath;
        claim.state.completionPhase = "image_recorded";
        claim.state.updatedAt = new Date().toISOString();
        await writeJsonAtomic(paths.progressPath, {
          ...progress,
          updatedAt: claim.state.updatedAt,
        });
        return { paths, item, state: { ...claim.state } };
      },
    });
  };

  const completePooledImageRevisionWorkerInternal = async (
    options,
    { recordPoolFeedback = true } = {},
  ) => {
    const {
      root,
      executionId,
      slot,
      concurrency,
      claimFence: expectedFence,
      generatedPath,
      generatedImageRoot,
      sessionRoots,
      verifyFenceInTransaction = null,
      maybeFault = () => {},
    } = requireExactSettlementClaim(options);
    const journal = await persistGeneratedPath({
      root,
      executionId,
      slot,
      concurrency,
      claimFence: expectedFence,
      generatedPath,
    });
    const queue = await readImageRevisionQueue(journal.paths);
    const lane = await laneRuntime({
      paths: journal.paths,
      queue,
      batchId: journal.item.batchId,
      fallbackConcurrency: concurrency,
    });
    const claimSpecificPaths = claimPaths(journal.paths, journal.state.workerReceiptNonce);
    let phase = "stage_output";
    try {
      const staged = await stageImagegenOutput({
        cacheRoot: journal.paths.revisionCacheDir,
        claimRoot: claimSpecificPaths.claimRoot,
        generatedPath,
      });
      phase = "collect_prompt_evidence";
      const evidence = await collectImagegenPromptEvidence({
        generatedImagePath: generatedPath,
        claimType: "revision",
        claimId: journal.item.imageId,
        nonce: journal.state.workerReceiptNonce,
        expectedPrompt: journal.item.effectivePrompt,
        generatedImageRoot,
        sessionRoots,
      });
      phase = "write_prompt_evidence";
      await writeImagegenPromptEvidence({
        evidenceRoot: claimSpecificPaths.claimRoot,
        evidencePath: claimSpecificPaths.promptEvidencePath,
        evidence,
      });
      await maybeFault("before_final_commit", { journal, staged, evidence });
      phase = "commit";
      await withPoolTransaction({
        paths: journal.paths,
        executionId,
        slot,
        operation: async () => {
          const progress = await readImageRevisionProgress(journal.paths);
          const current = findSlotClaim(progress, executionId, slot);
          if (!current || current.imageId !== journal.item.imageId) {
            throw new Error("图库完成提交时槽位 claim 已变化");
          }
          assertStoredClaimFence(expectedFence, journal.state);
          assertStoredClaimFence(expectedFence, current.state);
          if (verifyFenceInTransaction !== null) {
            if (typeof verifyFenceInTransaction !== "function") {
              throw new TypeError("verifyFenceInTransaction must be a function");
            }
            await verifyFenceInTransaction();
          }
          await commitPooledRevisionArtifacts({
            paths: journal.paths,
            item: journal.item,
            state: current.state,
            progress,
            staged,
            evidence,
            configuredConcurrency: lane.configuredConcurrency,
            poolStatePath: lane.poolStatePath,
            poolStateOptions: lane.poolStateOptions,
            recordPoolFeedback,
          });
          progress.items[journal.item.imageId] = {
            ...progress.items[journal.item.imageId],
            workerClaimId: expectedFence.claimId,
            workerClaimFence: expectedFence,
          };
          await writeJsonAtomic(journal.paths.progressPath, {
            ...progress,
            updatedAt: progress.items[journal.item.imageId].updatedAt,
          });
        },
      });
    } catch (error) {
      await recordImagegenFinalizationError({
        claimRoot: claimSpecificPaths.claimRoot,
        phase,
        error,
        retryCount: Math.max(0, journal.state.attempts - 1),
        generatedImagePath: generatedPath,
        evidencePath: claimSpecificPaths.promptEvidencePath,
        committing: phase === "commit",
      }).catch(() => undefined);
      throw error;
    }
    return { ...claimResultIdentity(journal.state), assetName: journal.item.assetName };
  };

  const failPooledImageRevisionWorkerInternal = async (
    options,
    { recordPoolFeedback = true } = {},
  ) => {
    const {
      root,
      executionId,
      slot,
      concurrency,
      claimFence: expectedFence,
      errorCode,
    } = requireExactSettlementClaim(options);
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
        if (!claim) throw new Error(`图库槽位 ${slot} 没有可失败的 claim`);
        assertStoredClaimFence(expectedFence, claim.state);
        const item = queue.items.find((candidate) => candidate.imageId === claim.imageId);
        if (!item) throw new Error("图库失败 claim 不属于当前队列");
        const selectedLane = await laneRuntime({
          paths,
          queue,
          batchId: item.batchId,
          fallbackConcurrency: concurrency,
        });
        normalizeRequiredClaimFence(options, canonicalLane(selectedLane.lane));
        const terminal = options.forceTerminal === true
          || claim.state.attempts >= MAX_IMAGE_REVISION_ATTEMPTS;
        const now = new Date().toISOString();
        progress.items[item.imageId] = {
          status: "failed",
          backend: "builtin",
          batchId: item.batchId,
          imageId: item.imageId,
          inputFingerprint: item.inputFingerprint,
          sourceSha256: item.sourceSha256,
          outputPath: item.outputPath,
          attempts: claim.state.attempts,
          error: `IMAGEGEN_${cleanText(errorCode)}`,
          updatedAt: now,
          retryable: !terminal,
          terminal,
          finalizationToken: claim.state.workerReceiptNonce,
          workerReceiptNonce: claim.state.workerReceiptNonce,
          workerClaimId: expectedFence.claimId,
          workerClaimFence: expectedFence,
          workerExecutionId: expectedFence.executionId,
          workerSlot: expectedFence.slot,
          promptEvidenceVersion: IMAGEGEN_PROMPT_EVIDENCE_VERSION,
        };
        await writeJsonAtomic(paths.progressPath, { ...progress, updatedAt: now });
        if (recordPoolFeedback) {
          await recordImagegenPoolFailure(
            selectedLane.poolStatePath,
            selectedLane.configuredConcurrency,
            errorCode,
            selectedLane.poolStateOptions,
          );
        }
        return { ...claimResultIdentity(claim.state), assetName: item.assetName };
      },
    });
  };

  return Object.freeze({
    recoverPooledImageRevisionClaimInternal,
    completePooledImageRevisionWorkerInternal,
    failPooledImageRevisionWorkerInternal,
  });
};
