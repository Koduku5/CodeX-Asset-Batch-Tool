import path from "node:path";

import {
  cleanText,
  readValidatedPngInfo,
  readPipelineLock,
  writeJsonAtomic,
} from "../pipeline_runtime.mjs";
import {
  IMAGEGEN_PROMPT_EVIDENCE_VERSION,
  collectImagegenPromptEvidence,
  readImagegenPromptEvidence,
  writeImagegenPromptEvidence,
} from "../imagegen-prompt-evidence.mjs";
import { makeImagegenExecScript } from "../imagegen-exec-script.mjs";
import {
  imagegenPoolAdmission,
  reconcileImagegenPoolState,
  recordImagegenPoolFailure,
} from "../imagegen-pool-state.mjs";
import { readImagegenPoolConfig } from "../imagegen-pool-config.mjs";
import { withImagegenPoolTransaction } from "../imagegen-pool-transaction.mjs";
import { stageImagegenOutput } from "../imagegen-output-staging.mjs";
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

const withPoolTransaction = async ({ paths, executionId, slot, operation }) => {
  return withImagegenPoolTransaction({
    lockPath: paths.queueMutationLockPath,
    lock: {
      kind: "image_revision_pool_mutation",
      key: `${executionId}:slot-${slot}`,
      leaseMode: "transient",
    },
    operation,
    acquireTimeoutMessage: "图库任务池短事务获取超时",
    releaseTimeoutMessage: "图库任务池短事务释放超时",
  });
};

const isActive = (state) => ["claim_pending", "generating"].includes(state?.status);
const isSlotClaim = (state, executionId, slot) => (
  state?.status === "generating"
  && state.workerExecutionId === executionId
  && state.workerSlot === slot
  && typeof state.workerReceiptNonce === "string"
);

const findSlotClaim = (progress, executionId, slot) => {
  let match = null;
  for (const [imageId, state] of Object.entries(progress.items)) {
    if (!isSlotClaim(state, executionId, slot)) continue;
    if (match) throw new Error(`图库槽位 ${slot} 同时持有多个 claim`);
    match = { imageId, state };
  }
  return match;
};

const claimPaths = (paths, nonce) => {
  const claimRoot = path.join(paths.revisionCacheDir, "claims", nonce);
  return {
    ...paths,
    claimRoot,
    workerReceiptPath: path.join(claimRoot, "worker-receipt.json"),
    promptEvidencePath: path.join(claimRoot, "prompt-evidence.json"),
  };
};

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
      const configuredConcurrency = (await readImagegenPoolConfig(
        paths.poolConfigPath,
        concurrency,
      )).configuredConcurrency;
      const [queue, progress] = await Promise.all([
        readImageRevisionQueue(paths),
        readImageRevisionProgress(paths),
      ]);
      if (progress.paused === true) return { done: true, paused: true };
      const resumed = findSlotClaim(progress, executionId, slot);
      if (resumed) {
        const item = queue.items.find((candidate) => candidate.imageId === resumed.imageId);
        if (!item || item.batchId !== batchId) throw new Error("图库槽位 claim 不属于当前批次");
        await verifySupplementaryReferences(paths, item);
        return workerResult({ paths: claimPaths(paths, resumed.state.workerReceiptNonce), item, state: resumed.state });
      }
      const poolState = await reconcileImagegenPoolState(paths.poolStatePath, configuredConcurrency);
      const activeStates = Object.values(progress.items).filter(isActive);
      const legacyActive = activeStates.some((state) => !cleanText(state.workerExecutionId));
      const durablePipelineLock = await readPipelineLock(paths.pipelineLockPath);
      if (legacyActive || durablePipelineLock) {
        return { done: true, busy: true, compatibilityClaimActive: true };
      }
      const activeCount = activeStates.length;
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
  if (progress.paused === true) return { done: true, paused: true };
  const active = Object.values(progress.items).some(
    (state) => state?.batchId === batchId && isActive(state),
  );
  if (active) return { done: false, active: true };
  return selectedItem({ queue, progress, batchId }) ? { done: false } : { done: true };
};

const persistGeneratedPath = async ({ root, executionId, slot, generatedPath }) => {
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

export const completePooledImageRevisionWorker = async ({
  root,
  executionId,
  slot,
  concurrency,
  generatedPath,
  generatedImageRoot,
  sessionRoots,
  maybeFault = () => {},
}) => {
  const journal = await persistGeneratedPath({ root, executionId, slot, generatedPath });
  const configuredConcurrency = (await readImagegenPoolConfig(
    journal.paths.poolConfigPath,
    concurrency,
  )).configuredConcurrency;
  const claimSpecificPaths = claimPaths(journal.paths, journal.state.workerReceiptNonce);
  const staged = await stageImagegenOutput({
    cacheRoot: journal.paths.revisionCacheDir,
    claimRoot: claimSpecificPaths.claimRoot,
    generatedPath,
  });
  const evidence = await collectImagegenPromptEvidence({
    generatedImagePath: generatedPath,
    claimType: "revision",
    claimId: journal.item.imageId,
    nonce: journal.state.workerReceiptNonce,
    expectedPrompt: journal.item.effectivePrompt,
    generatedImageRoot,
    sessionRoots,
  });
  await writeImagegenPromptEvidence({
    evidenceRoot: path.dirname(claimSpecificPaths.promptEvidencePath),
    evidencePath: claimSpecificPaths.promptEvidencePath,
    evidence,
  });
  await maybeFault("before_final_commit", { journal, staged, evidence });
  await withPoolTransaction({
    paths: journal.paths,
    executionId,
    slot,
    operation: async () => {
      const progress = await readImageRevisionProgress(journal.paths);
      const current = findSlotClaim(progress, executionId, slot);
      if (!current
        || current.imageId !== journal.item.imageId
        || current.state.workerReceiptNonce !== journal.state.workerReceiptNonce) {
        throw new Error("图库完成提交时槽位 claim 已变化");
      }
      await commitPooledRevisionArtifacts({
        paths: journal.paths,
        item: journal.item,
        state: current.state,
        progress,
        staged,
        evidence,
        configuredConcurrency,
      });
    },
  });
  return { claimId: journal.state.workerReceiptNonce, assetName: journal.item.assetName };
};

export const failPooledImageRevisionWorker = async ({
  root,
  executionId,
  slot,
  concurrency,
  errorCode,
}) => {
  const paths = getImageRevisionPaths(root);
  const configuredConcurrency = (await readImagegenPoolConfig(
    paths.poolConfigPath,
    concurrency,
  )).configuredConcurrency;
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
      const item = queue.items.find((candidate) => candidate.imageId === claim.imageId);
      if (!item) throw new Error("图库失败 claim 不属于当前队列");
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
      await recordImagegenPoolFailure(paths.poolStatePath, configuredConcurrency, errorCode);
      return { claimId: claim.state.workerReceiptNonce, assetName: item.assetName };
    },
  });
};

// A Codex worker can vanish before it has a chance to call fail-and-next.
// Recovery is intentionally performed by the server rather than by another
// worker. Fully staged results are committed idempotently; earlier claims are
// changed to failed so all late complete/fail calls close without publishing.
export const recoverPooledImageRevisionBatch = async ({ root, batchId }) => {
  const paths = getImageRevisionPaths(root);
  const configuredConcurrency = (await readImagegenPoolConfig(
    paths.poolConfigPath,
    3,
  )).configuredConcurrency;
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
            configuredConcurrency,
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
          // Keep the former nonce solely as an audit token.  It is no longer
          // a live claim because start/complete/fail only accept generating.
          finalizationToken: state.workerReceiptNonce,
          workerReceiptNonce: state.workerReceiptNonce,
          promptEvidenceVersion: IMAGEGEN_PROMPT_EVIDENCE_VERSION,
        };
        revoked.push(imageId);
      }
      if (revoked.length) {
        await writeJsonAtomic(paths.progressPath, { ...progress, updatedAt: now });
      }
      return {
        revoked: Object.freeze(revoked),
        completed: Object.freeze(completed),
      };
    },
  });
};
