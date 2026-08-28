import path from "node:path";

import {
  classifyTransientPipelineLockOwner,
  cleanText,
  readValidatedPngInfo,
  readPipelineLock,
  writeJsonAtomic,
} from "../pipeline_runtime.mjs";
import {
  IMAGEGEN_PROMPT_EVIDENCE_VERSION,
  collectImagegenPromptEvidence,
  writeImagegenPromptEvidence,
} from "../imagegen-prompt-evidence.mjs";
import { makeImagegenExecScript } from "../imagegen-exec-script.mjs";
import {
  imagegenPoolAdmission,
  reconcileImagegenPoolState,
  recordImagegenPoolFailure,
} from "../imagegen-pool-state.mjs";
import { readImagegenPoolConfig } from "../imagegen-pool-config.mjs";
import { stageImagegenOutput } from "../imagegen-output-staging.mjs";
import { recordImagegenFinalizationError } from "../imagegen-finalization-diagnostic.mjs";
import { MAX_IMAGE_REVISION_ATTEMPTS } from "./constants.mjs";
import {
  assertRevisionOutputAbsent,
  assertRevisionSourceUnchanged,
  ensureRevisionOutputParent,
} from "./file-contracts.mjs";
import { makeImageRevisionWorkerJob } from "./claim-runtime.mjs";
import {
  assertProgressMatchesQueueItem,
  readImageRevisionProgress,
} from "./progress-contracts.mjs";
import { createWorkerReceiptNonce } from "./receipt-contracts.mjs";
import {
  getImageRevisionPaths,
  resolveRevisionOutputPath,
  resolveRevisionSourcePath,
} from "./paths.mjs";
import { readImageRevisionQueue } from "./queue-store.mjs";
import { commitPooledRevisionArtifacts } from "./pooled-finalization.mjs";
import {
  claimPaths,
  findSlotClaim,
  isActive,
  withPoolTransaction,
} from "./pooled-worker-runtime.mjs";

const DERIVATION_CONCURRENCY = 4;
const DERIVATION_OPERATIONS = new Set(["derivation", "derivation_revision"]);

const laneForItem = (item) => DERIVATION_OPERATIONS.has(item?.operation)
  ? "derivation"
  : "revision";

const laneForBatch = (queue, batchId) => {
  const items = queue.items.filter((item) => item.batchId === batchId);
  if (!items.length) throw new Error("图库批次不存在");
  const lanes = new Set(items.map(laneForItem));
  if (lanes.size !== 1) throw new Error("图库批次混用了返修与衍生任务");
  return [...lanes][0];
};

const laneRuntime = async ({ paths, queue, batchId, fallbackConcurrency }) => {
  const lane = laneForBatch(queue, batchId);
  if (lane === "derivation") {
    return {
      lane,
      configuredConcurrency: DERIVATION_CONCURRENCY,
      poolStatePath: paths.derivationPoolStatePath,
      poolStateOptions: { preserveEffectiveOnIncrease: true },
    };
  }
  return {
    lane,
    configuredConcurrency: (await readImagegenPoolConfig(
      paths.poolConfigPath,
      fallbackConcurrency,
    )).configuredConcurrency,
    poolStatePath: paths.poolStatePath,
    poolStateOptions: undefined,
  };
};

const activeCountForLane = (queue, progress, lane) => {
  const itemByImageId = new Map(queue.items.map((item) => [item.imageId, item]));
  return Object.entries(progress.items).filter(([imageId, state]) => (
    isActive(state) && laneForItem(itemByImageId.get(imageId)) === lane
  )).length;
};

export {
  recoverPooledImageRevisionBatch,
  recoverPooledImageRevisionClaim,
} from "./pooled-recovery.mjs";

const verifySupplementaryReferences = async (paths, item) => {
  if (item.operation !== "prompt_redraw") return;
  for (const reference of item.promptRedraw.referenceSnapshots) {
    const resolved = resolveRevisionSourcePath(paths, reference.sourcePath);
    const snapshot = await readValidatedPngInfo(resolved.absolute);
    if (!snapshot || snapshot.sha256 !== reference.sha256 || snapshot.size !== reference.size) {
      throw new Error(`Prompt 重绘补充参考图已变化：${reference.imageId}`);
    }
  }
};

const workerResult = ({ paths, item, state }) => {
  const full = makeImageRevisionWorkerJob({ paths, item, state, resumed: true });
  const referencedImagePaths = full.referenced_image_paths;
  return {
    done: false,
    claimId: state.workerReceiptNonce,
    assetName: item.assetName,
    attempts: state.attempts,
    operation: item.operation,
    imagegenRequest: {
      prompt: item.effectivePrompt,
      referenced_image_paths: referencedImagePaths,
      execScript: makeImagegenExecScript({
        prompt: item.effectivePrompt,
        referencedImagePaths,
      }),
    },
  };
};

const selectedItem = ({ queue, progress, batchId }) => {
  for (const item of queue.items) {
    if (item.batchId !== batchId) continue;
    const state = progress.items[item.imageId];
    assertProgressMatchesQueueItem(state, item);
    if (state?.status === "completed" || isActive(state)) continue;
    if (state?.status === "failed" && (state.terminal || state.attempts >= MAX_IMAGE_REVISION_ATTEMPTS)) {
      continue;
    }
    if (item.operation === "prompt_redraw" && item.preparation?.status !== "ready") continue;
    return { item, prior: state?.status === "failed" ? state : null };
  }
  return null;
};

const makeGeneratingState = ({ item, prior, sourceSnapshot, nonce, executionId, slot }) => {
  const now = new Date().toISOString();
  return {
    status: "generating",
    backend: "builtin",
    batchId: item.batchId,
    imageId: item.imageId,
    inputFingerprint: item.inputFingerprint,
    sourceSha256: item.sourceSha256,
    outputPath: item.outputPath,
    attempts: (prior?.attempts ?? 0) + 1,
    error: "",
    claimedAt: now,
    updatedAt: now,
    workerReceiptNonce: nonce,
    workerExecutionId: executionId,
    workerSlot: slot,
    promptEvidenceVersion: IMAGEGEN_PROMPT_EVIDENCE_VERSION,
    completionPhase: "claimed",
    outputBaseline: { exists: false },
    sourceSnapshot,
  };
};

export const startPooledImageRevisionWorker = async ({
  root,
  executionId,
  batchId,
  slot,
  concurrency,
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
      const lane = await laneRuntime({
        paths,
        queue,
        batchId,
        fallbackConcurrency: concurrency,
      });
      const resumed = findSlotClaim(progress, executionId, slot);
      if (resumed) {
        const item = queue.items.find((candidate) => candidate.imageId === resumed.imageId);
        if (!item || item.batchId !== batchId) throw new Error("图库槽位 claim 不属于当前批次");
        await verifySupplementaryReferences(paths, item);
        return workerResult({ paths: claimPaths(paths, resumed.state.workerReceiptNonce), item, state: resumed.state });
      }
      const poolState = await reconcileImagegenPoolState(
        lane.poolStatePath,
        lane.configuredConcurrency,
        lane.poolStateOptions,
      );
      const activeStates = Object.values(progress.items).filter(isActive);
      const legacyActive = activeStates.some((state) => !cleanText(state.workerExecutionId));
      const observedPipelineLock = await readPipelineLock(paths.pipelineLockPath);
      const transientOwner = observedPipelineLock?.leaseMode === "transient"
        ? await classifyTransientPipelineLockOwner(observedPipelineLock)
        : null;
      const pipelineLock = ["dead", "identity_mismatch"].includes(transientOwner)
        ? null
        : observedPipelineLock;
      const incompatiblePipelineLock = pipelineLock
        && !(pipelineLock.leaseMode === "durable"
          && pipelineLock.kind === "image_generation");
      if (legacyActive || incompatiblePipelineLock) {
        return { done: true, busy: true, compatibilityClaimActive: true };
      }
      const activeCount = activeCountForLane(queue, progress, lane.lane);
      const blocked = imagegenPoolAdmission({ state: poolState, slot, activeCount });
      if (blocked) return blocked;
      const selected = selectedItem({ queue, progress, batchId });
      if (!selected) return { done: true };
      const { item, prior } = selected;
      const source = resolveRevisionSourcePath(paths, item.sourcePath);
      const output = resolveRevisionOutputPath(paths, item.outputPath);
      const sourceSnapshot = await assertRevisionSourceUnchanged(paths, item, source);
      await verifySupplementaryReferences(paths, item);
      await ensureRevisionOutputParent(paths, output);
      await assertRevisionOutputAbsent(paths, output);
      const nonce = createWorkerReceiptNonce();
      const state = makeGeneratingState({
        item,
        prior,
        sourceSnapshot,
        nonce,
        executionId,
        slot,
      });
      progress.items[item.imageId] = state;
      await writeJsonAtomic(paths.progressPath, {
        ...progress,
        updatedAt: new Date().toISOString(),
      });
      return workerResult({ paths: claimPaths(paths, nonce), item, state });
    },
  });
};

export const getPooledImageRevisionWorkerStatus = async ({ root, batchId }) => {
  const paths = getImageRevisionPaths(root);
  const [queue, progress] = await Promise.all([
    readImageRevisionQueue(paths),
    readImageRevisionProgress(paths),
  ]);
  const active = Object.values(progress.items).some(
    (state) => state?.batchId === batchId && isActive(state),
  );
  if (active) return { done: false, active: true };
  return selectedItem({ queue, progress, batchId }) ? { done: false } : { done: true };
};

const requireExactSettlementClaim = (options) => {
  if (!options || typeof options !== "object" || Array.isArray(options)
    || typeof options.claimId !== "string" || !options.claimId
    || options.claimId.trim() !== options.claimId
    || /[\u0000-\u001f\u007f]/u.test(options.claimId)) {
    throw new TypeError("图库 pooled-worker 结算必须携带精确且非空的 claimId");
  }
  return options;
};

const persistGeneratedPath = async ({
  root, executionId, slot, claimId: expectedClaimId, generatedPath,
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
      if (!claim) throw new Error(`图库槽位 ${slot} 没有可完成的 claim`);
      const item = queue.items.find((candidate) => candidate.imageId === claim.imageId);
      if (!item) throw new Error("图库 claim 不属于当前队列");
      if (claim.state.workerReceiptNonce !== expectedClaimId) {
        throw new Error("图库完成回写 claim 已变化，拒绝采用迟到的 ImageGen 结果");
      }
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

export const completePooledImageRevisionWorker = async (options) => {
  const {
    root,
    executionId,
    slot,
    concurrency,
    claimId: expectedClaimId,
    generatedPath,
    generatedImageRoot,
    sessionRoots,
    maybeFault = () => {},
  } = requireExactSettlementClaim(options);
  const journal = await persistGeneratedPath({
    root,
    executionId,
    slot,
    claimId: expectedClaimId,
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
        if (!current
          || current.imageId !== journal.item.imageId
          || journal.state.workerReceiptNonce !== expectedClaimId
          || current.state.workerReceiptNonce !== expectedClaimId) {
          throw new Error("图库完成提交时槽位 claim 已变化");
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
  return { claimId: journal.state.workerReceiptNonce, assetName: journal.item.assetName };
};

export const failPooledImageRevisionWorker = async (options) => {
  const {
    root,
    executionId,
    slot,
    concurrency,
    claimId: expectedClaimId,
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
      if (claim.state.workerReceiptNonce !== expectedClaimId) {
        throw new Error("图库失败提交 claim 已变化，拒绝修改新的 claim");
      }
      const item = queue.items.find((candidate) => candidate.imageId === claim.imageId);
      if (!item) throw new Error("图库失败 claim 不属于当前队列");
      const selectedLane = await laneRuntime({
        paths,
        queue,
        batchId: item.batchId,
        fallbackConcurrency: concurrency,
      });
      const terminal = claim.state.attempts >= MAX_IMAGE_REVISION_ATTEMPTS;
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
        promptEvidenceVersion: IMAGEGEN_PROMPT_EVIDENCE_VERSION,
      };
      await writeJsonAtomic(paths.progressPath, { ...progress, updatedAt: now });
      await recordImagegenPoolFailure(
        selectedLane.poolStatePath,
        selectedLane.configuredConcurrency,
        errorCode,
        selectedLane.poolStateOptions,
      );
      return { claimId: claim.state.workerReceiptNonce, assetName: item.assetName };
    },
  });
};
