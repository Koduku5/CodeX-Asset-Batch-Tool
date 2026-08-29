/**
 * Durable settlement and recovery for an existing ordinary generation claim.
 *
 * This module never selects or claims the next queue item. Claim authority
 * remains at the pooled-worker coordinator boundary.
 */
import path from "node:path";

import {
  MAX_IMAGE_ATTEMPTS,
  attemptEntryFor,
  normalizeAttemptLedger,
  readValidatedPngInfo,
  resolveImageOutputPath,
  writeJsonAtomic,
} from "../pipeline_runtime.mjs";
import {
  getImageGenerationReceiptPaths,
  WORKER_RECEIPT_NONCE_PATTERN,
  writeImageGenerationWorkerReceipt,
} from "./worker-receipt.mjs";
import {
  ClaimFenceContractError,
  assertClaimFenceV1,
  normalizeClaimFenceV1,
} from "../imagegen-claim-contract.mjs";
import {
  completeRecoveryImagegenPromptEvidence,
  collectImagegenPromptEvidence,
  readImagegenPromptEvidence,
  writeImagegenPromptEvidence,
} from "../imagegen-prompt-evidence.mjs";
import { stageImagegenOutput } from "../imagegen-output-staging.mjs";
import { recordImagegenFinalizationError } from "../imagegen-finalization-diagnostic.mjs";
import {
  ensureImageGenerationExecutionSession,
} from "./execution-session.mjs";
import {
  recordImagegenPoolFailure,
} from "../imagegen-pool-state.mjs";
import {
  commitPooledGenerationArtifacts,
  discardPreparedPooledGenerationArtifacts,
  preparePooledGenerationArtifacts,
} from "./pooled-finalization.mjs";
import {
  assertContextRootUnchanged,
  configuredConcurrencyFor,
  findSlotClaim,
  openContext,
  readProgress,
  withQueueTransaction,
} from "./pool-context.mjs";

const failFenceScope = (message, details = {}) => {
  throw new ClaimFenceContractError("CLAIM_FENCE_SCOPE_MISMATCH", message, { details });
};

const PNG_SHA256 = /^[0-9a-f]{64}$/u;

const formalOutputHashConflict = (message) => {
  const error = new Error(message);
  error.code = "FORMAL_OUTPUT_HASH_CONFLICT";
  error.reasonCode = "FORMAL_OUTPUT_HASH_CONFLICT";
  error.protectedRecovery = true;
  return error;
};

const assertExpectedPngSha256 = (snapshot, expectedPngSha256) => {
  if (!snapshot || typeof snapshot !== "object") {
    throw formalOutputHashConflict("ImageGen 正式输出不存在或不是有效 PNG，禁止完成恢复");
  }
  if (expectedPngSha256 === null || expectedPngSha256 === undefined) {
    return snapshot.sha256;
  }
  if (!PNG_SHA256.test(expectedPngSha256)) {
    throw new TypeError("expectedPngSha256 must be a lowercase SHA-256 digest");
  }
  if (snapshot.sha256 !== expectedPngSha256) {
    throw formalOutputHashConflict("ImageGen 输出 PNG 与官方回执 SHA-256 不一致，禁止正式落库");
  }
  return snapshot.sha256;
};

const assertCompletedFormalOutput = async ({ root, opened, item, state, expectedPngSha256 }) => {
  const output = resolveImageOutputPath(root, opened.imageOutputRoot, item.outputPath);
  const snapshot = await readValidatedPngInfo(output.absolute);
  const recorded = state?.file;
  if (!snapshot || !recorded
    || snapshot.sha256 !== recorded.sha256
    || snapshot.size !== recorded.size
    || snapshot.width !== recorded.width
    || snapshot.height !== recorded.height) {
    throw formalOutputHashConflict(
      "已完成 generation claim 的正式 PNG 与不可变进度证据不一致"
    );
  }
  return assertExpectedPngSha256(snapshot, expectedPngSha256);
};

const withFinalProjectIntegrity = async (wrapper, operation) => {
  if (wrapper === null || wrapper === undefined) {
    const error = new Error("正式落库缺少 server-owned project integrity gate");
    error.code = "PROJECT_INTEGRITY_GATE_REQUIRED";
    error.reasonCode = "PROJECT_INTEGRITY_GATE_REQUIRED";
    throw error;
  }
  if (typeof wrapper !== "function") {
    throw new TypeError("withProjectIntegrityClear must be a function");
  }
  return wrapper(operation);
};

export const normalizeRequiredClaimFence = (options, expectedLane = "generation") => {
  const fence = normalizeClaimFenceV1(options?.claimFence);
  if (fence.lane !== expectedLane) {
    failFenceScope("Claim fence lane 与 pooled-worker lane 不一致", {
      expectedLane,
      observedLane: fence.lane,
    });
  }
  if (fence.executionId !== options.executionId || fence.slot !== options.slot) {
    failFenceScope("Claim fence 与 pooled-worker execution/slot 不一致", {
      expectedExecutionId: options.executionId,
      expectedSlot: options.slot,
      observedExecutionId: fence.executionId,
      observedSlot: fence.slot,
    });
  }
  if (!WORKER_RECEIPT_NONCE_PATTERN.test(fence.nonce)) {
    throw new ClaimFenceContractError(
      "CLAIM_FENCE_INVALID",
      "ClaimFenceV1.nonce 必须是可用于本地 worker receipt 的 UUID v4",
      { details: { field: "nonce" } },
    );
  }
  if (Object.hasOwn(options, "claimId") && options.claimId !== fence.claimId) {
    failFenceScope("claimId 兼容参数与 ClaimFenceV1.claimId 不一致", {
      expectedClaimId: fence.claimId,
      observedClaimId: options.claimId,
    });
  }
  return fence;
};

export const assertStoredClaimFence = (expectedFence, state) => assertClaimFenceV1({
  expected: expectedFence,
  observed: state?.workerClaimFence,
});

export const claimResultIdentity = (state) => {
  const claimFence = normalizeClaimFenceV1(state?.workerClaimFence);
  return Object.freeze({ claimId: claimFence.claimId, claimFence });
};

export const assertClaimItemIdentity = (item, state, message) => {
  if (
    state?.assetFingerprint !== item?.assetFingerprint
    || state?.assetInputFingerprint !== item?.assetInputFingerprint
  ) {
    throw new Error(message);
  }
};

const findCompletedSlotClaim = ({
  progress,
  executionId,
  slot,
  allowedKeys,
  expectedFence,
}) => {
  if (!(allowedKeys instanceof Set)) {
    throw new TypeError("已完成 claim 恢复缺少严格的活动范围");
  }
  const matches = [];
  for (const [key, state] of Object.entries(progress.items)) {
    if (
      state?.status !== "completed"
      || state.workerExecutionId !== executionId
      || state.workerSlot !== slot
      || state?.workerClaimFence?.claimId !== expectedFence.claimId
    ) {
      continue;
    }
    if (!allowedKeys.has(key)) {
      throw new Error(`槽位 ${slot} 的已完成 claim 位于当前活动范围外：${key}；禁止普通恢复`);
    }
    assertStoredClaimFence(expectedFence, state);
    matches.push([key, state]);
  }
  if (matches.length > 1) {
    throw new Error(`槽位 ${slot} 存在多个相同回执的已完成 claim`);
  }
  return matches
    .sort((left, right) => String(right[1].updatedAt).localeCompare(String(left[1].updatedAt)))[0]
    ?? null;
};

const persistGeneratedPath = async (options, { manageExecutionSession = true } = {}) => {
  const { root, executionId, slot, generatedPath } = options;
  const expectedFence = normalizeRequiredClaimFence(options);
  const opened = await openContext({ root });
  await assertContextRootUnchanged(opened);
  if (manageExecutionSession) {
    await ensureImageGenerationExecutionSession(opened.cacheDir, executionId);
  }
  return withQueueTransaction({
    context: opened,
    storage: opened.storage,
    executionId,
    slot,
    operation: async () => {
      const progress = await readProgress(opened.progressPath, opened.context.queue.routingFingerprint);
      const claim = findSlotClaim({
        progress,
        executionId,
        slot,
        allowedKeys: opened.context.activeScopeKeys,
      });
      if (!claim) throw new Error(`槽位 ${slot} 没有可完成的出图 claim`);
      const state = claim.state;
      assertStoredClaimFence(expectedFence, state);
      if (state.generatedImagePath && path.resolve(state.generatedImagePath) !== generatedPath) {
        throw new Error("当前 claim 已绑定另一份 ImageGen 输出，禁止替换");
      }
      state.generatedImagePath = generatedPath;
      state.completionPhase = state.completionPhase === "claimed" ? "image_recorded" : state.completionPhase;
      state.updatedAt = new Date().toISOString();
      await writeJsonAtomic(opened.progressPath, progress);
      const item = opened.context.itemByKey.get(claim.key);
      if (!item) throw new Error("当前 claim 不属于出图队列");
      assertClaimItemIdentity(item, state, "当前 claim 的资产输入身份已变化，禁止完成回写");
      return { ...opened, key: claim.key, item, state: { ...state } };
    },
  });
};

const finalize = async ({
  root,
  executionId,
  slot,
  claimFence,
  generatedPath,
  publicationSourcePath = generatedPath,
  generatedImageRoot,
  sessionRoots,
  expectedPngSha256 = null,
  recoveryPromptEvidence = null,
  recoveryExpectedPromptSha256 = null,
  verifyFenceInTransaction = null,
  withProjectIntegrityClear = null,
  maybeFault = () => {},
}, { recordPoolFeedback = true, manageExecutionSession = true } = {}) => {
  const journal = await persistGeneratedPath({
    root,
    executionId,
    slot,
    claimFence,
    generatedPath,
  }, { manageExecutionSession });
  const expectedFence = normalizeRequiredClaimFence({
    root,
    executionId,
    slot,
    claimFence,
  });
  const { item, state } = journal;
  const expectedPrompt = journal.context.finalRequestByKey.get(item.key)?.prompt;
  if (!expectedPrompt) throw new Error(`任务 ${item.key} 缺少定稿 ImageGen 请求`);
  await assertContextRootUnchanged(journal);
  const receiptPaths = getImageGenerationReceiptPaths(root, journal.cacheDir, { nonce: state.workerReceiptNonce });
  const claimRoot = path.dirname(receiptPaths.promptEvidencePath);
  let phase = "stage_output";
  let publication = null;
  let recoveryJournalEvidence = null;
  try {
    const staged = await stageImagegenOutput({
      cacheRoot: receiptPaths.workerCacheDir,
      claimRoot,
      generatedPath: publicationSourcePath,
    });
    assertExpectedPngSha256(staged.snapshot, expectedPngSha256);
    recoveryJournalEvidence = Object.freeze({
      stagedPath: staged.path,
      pngSha256: staged.snapshot.sha256,
    });
    phase = "collect_prompt_evidence";
    const evidence = recoveryPromptEvidence === null
      ? await collectImagegenPromptEvidence({
          generatedImagePath: generatedPath,
          claimType: "generation",
          claimId: item.key,
          nonce: state.workerReceiptNonce,
          expectedPrompt,
          generatedImageRoot,
          sessionRoots,
        })
      : completeRecoveryImagegenPromptEvidence({
          evidence: recoveryPromptEvidence,
          expectedPrompt,
          expectedPromptSha256: recoveryExpectedPromptSha256,
        });
    phase = "write_prompt_evidence";
    await writeImagegenPromptEvidence({
      evidenceRoot: claimRoot,
      evidencePath: receiptPaths.promptEvidencePath,
      evidence,
    });
    await assertContextRootUnchanged(journal);
    const prepared = await preparePooledGenerationArtifacts({
      root,
      opened: journal,
      item,
      state,
      staged,
      evidence,
    });
    try {
      await maybeFault("before_final_commit", { journal, staged, evidence, prepared });
      phase = "commit";
      publication = await withFinalProjectIntegrity(withProjectIntegrityClear, (publicationAuthority) => (
        withQueueTransaction({
          context: journal,
          storage: journal.storage,
          executionId,
          slot,
          operation: async () => {
            const progress = await readProgress(
              journal.progressPath,
              journal.context.queue.routingFingerprint,
            );
            const claim = findSlotClaim({
              progress,
              executionId,
              slot,
              allowedKeys: journal.context.activeScopeKeys,
            });
            if (!claim || claim.key !== item.key) {
              throw new Error("完成提交时当前槽位 claim 已变化");
            }
            assertStoredClaimFence(expectedFence, state);
            assertStoredClaimFence(expectedFence, claim.state);
            assertClaimItemIdentity(item, claim.state, "完成提交时 claim 的资产输入身份已变化");
            if (verifyFenceInTransaction !== null) {
              if (typeof verifyFenceInTransaction !== "function") {
                throw new TypeError("verifyFenceInTransaction must be a function");
              }
              await verifyFenceInTransaction(publicationAuthority);
            }
            const committed = await commitPooledGenerationArtifacts({
              root,
              opened: journal,
              item,
              state: claim.state,
              progress,
              receiptPaths,
              staged,
              evidence,
              recordPoolFeedback,
              maybeFault,
              prepared,
              projectIntegrityVerified: true,
            });
            return Object.freeze({
              ...committed,
              recoveryJournalEvidence,
            });
          },
        })
      ));
    } finally {
      await discardPreparedPooledGenerationArtifacts(prepared).catch(() => {});
    }
  } catch (error) {
    await recordImagegenFinalizationError({
      claimRoot,
      phase,
      error,
      retryCount: Math.max(0, state.attempts - 1),
      generatedImagePath: generatedPath,
      evidencePath: receiptPaths.promptEvidencePath,
      committing: phase === "commit",
    }).catch(() => undefined);
    throw error;
  }
  return {
    context: journal,
    result: {
      ...claimResultIdentity(state),
      assetName: item.assetName,
      pngSha256: publication.pngSha256,
      recoveryJournalEvidence,
    },
  };
};

const failClaim = async (
  options,
  { recordPoolFeedback = true, manageExecutionSession = true } = {},
) => {
  const { root, executionId, slot, errorCode } = options;
  const expectedFence = normalizeRequiredClaimFence(options);
  const opened = await openContext({ root });
  await assertContextRootUnchanged(opened);
  if (manageExecutionSession) {
    await ensureImageGenerationExecutionSession(opened.cacheDir, executionId);
  }
  const result = await withQueueTransaction({
    context: opened,
    storage: opened.storage,
    executionId,
    slot,
    operation: async () => {
      const progress = await readProgress(opened.progressPath, opened.context.queue.routingFingerprint);
      const claim = findSlotClaim({
        progress,
        executionId,
        slot,
        allowedKeys: opened.context.activeScopeKeys,
      });
      if (!claim) throw new Error(`槽位 ${slot} 没有可失败的出图 claim`);
      assertStoredClaimFence(expectedFence, claim.state);
      const item = opened.context.itemByKey.get(claim.key);
      if (!item) throw new Error("失败提交 claim 不属于当前队列");
      const state = claim.state;
      assertClaimItemIdentity(item, state, "失败提交 claim 的资产输入身份已变化");
      const receiptPaths = getImageGenerationReceiptPaths(root, opened.cacheDir, { nonce: state.workerReceiptNonce });
      await writeImageGenerationWorkerReceipt(receiptPaths, {
        version: 1,
        kind: "image-generation-worker-receipt",
        nonce: state.workerReceiptNonce,
        key: item.key,
        status: "failed",
        outputPath: item.outputPath,
        usedPrompt: "",
        error: `IMAGEGEN_${errorCode}`,
      });
      const attemptLedger = normalizeAttemptLedger(state);
      const builtinAttempt = attemptEntryFor(attemptLedger, "builtin", state.builtinPromptFingerprint);
      attemptLedger.builtin = {
        ...builtinAttempt,
        attempts: state.attempts,
        lastError: `IMAGEGEN_${errorCode}`,
        updatedAt: new Date().toISOString(),
      };
      progress.items[item.key] = {
        ...state,
        status: "failed",
        error: `IMAGEGEN_${errorCode}`,
        updatedAt: new Date().toISOString(),
        completionPhase: "failed",
        retryable: options.forceTerminal !== true && state.attempts < MAX_IMAGE_ATTEMPTS,
        terminal: options.forceTerminal === true || state.attempts >= MAX_IMAGE_ATTEMPTS,
        attemptLedger,
      };
      await writeJsonAtomic(opened.progressPath, progress);
      if (recordPoolFeedback) {
        await recordImagegenPoolFailure(
          opened.poolStatePath,
          configuredConcurrencyFor(opened.context),
          errorCode,
        );
      }
      return { ...claimResultIdentity(state), assetName: item.assetName };
    },
  });
  return { context: opened, result };
};

const recoverGenerationClaim = async (
  options,
  { recordPoolFeedback = true, manageExecutionSession = true } = {},
) => {
  const { root, executionId, slot } = options;
  const expectedFence = normalizeRequiredClaimFence(options);
  const opened = await openContext({ root });
  await assertContextRootUnchanged(opened);
  if (manageExecutionSession) {
    await ensureImageGenerationExecutionSession(opened.cacheDir, executionId);
  }
  const observed = await withQueueTransaction({
    context: opened,
    storage: opened.storage,
    executionId,
    slot,
    operation: async () => {
      const progress = await readProgress(opened.progressPath, opened.context.queue.routingFingerprint);
      const claim = findSlotClaim({
        progress,
        executionId,
        slot,
        allowedKeys: opened.context.activeScopeKeys,
      });
      if (claim && claim.state?.workerClaimFence?.claimId !== expectedFence.claimId) {
        const prior = findCompletedSlotClaim({
          progress,
          executionId,
          slot,
          allowedKeys: opened.context.activeScopeKeys,
          expectedFence,
        });
        if (!prior) throw new Error("回写 claim 已变化，拒绝采用迟到的 ImageGen 结果");
        const item = opened.context.itemByKey.get(prior[0]);
        if (!item) throw new Error("已完成 claim 不属于当前队列");
        assertClaimItemIdentity(item, prior[1], "已完成 claim 的资产输入身份已变化，禁止普通恢复");
        return {
          context: opened,
          recovered: {
            ...claimResultIdentity(prior[1]),
            assetName: item.assetName,
            pngSha256: assertExpectedPngSha256(
              prior[1].file,
              options.expectedPngSha256,
            ),
          },
          state: prior[1],
        };
      }
      if (!claim) {
        const prior = findCompletedSlotClaim({
          progress,
          executionId,
          slot,
          allowedKeys: opened.context.activeScopeKeys,
          expectedFence,
        });
        if (!prior) throw new Error(`槽位 ${slot} 没有可恢复的出图 claim`);
        const item = opened.context.itemByKey.get(prior[0]);
        if (!item) throw new Error("已完成 claim 不属于当前队列");
        assertClaimItemIdentity(item, prior[1], "已完成 claim 的资产输入身份已变化，禁止普通恢复");
        return {
          context: opened,
          recovered: {
            ...claimResultIdentity(prior[1]),
            assetName: item.assetName,
            pngSha256: assertExpectedPngSha256(
              prior[1].file,
              options.expectedPngSha256,
            ),
          },
          state: prior[1],
        };
      }
      assertStoredClaimFence(expectedFence, claim.state);
      const item = opened.context.itemByKey.get(claim.key);
      if (!item) throw new Error("恢复提交 claim 不属于当前队列");
      const state = claim.state;
      assertClaimItemIdentity(item, state, "恢复提交 claim 的资产输入身份已变化");
      const receiptPaths = getImageGenerationReceiptPaths(root, opened.cacheDir, {
        nonce: state.workerReceiptNonce,
      });
      const stagedPath = path.join(path.dirname(receiptPaths.promptEvidencePath), "generated-output.png");
      return {
        context: opened,
        recovered: null,
        state: { ...state },
        candidate: Object.freeze({ item, receiptPaths, stagedPath }),
      };
    },
  });
  if (observed.recovered) {
    const receiptPaths = getImageGenerationReceiptPaths(root, opened.cacheDir, {
      nonce: observed.state.workerReceiptNonce,
    });
    const stagedPath = path.join(path.dirname(receiptPaths.promptEvidencePath), "generated-output.png");
    const stagedSnapshot = await readValidatedPngInfo(stagedPath);
    const recoveryJournalEvidence = stagedSnapshot === null
      ? null
      : Object.freeze({
          stagedPath,
          pngSha256: assertExpectedPngSha256(stagedSnapshot, options.expectedPngSha256),
        });
    const confirmed = await withFinalProjectIntegrity(
      options.withProjectIntegrityClear,
      (publicationAuthority) => withQueueTransaction({
        context: opened,
        storage: opened.storage,
        executionId,
        slot,
        operation: async () => {
          const progress = await readProgress(
            opened.progressPath,
            opened.context.queue.routingFingerprint,
          );
          const prior = findCompletedSlotClaim({
            progress,
            executionId,
            slot,
            allowedKeys: opened.context.activeScopeKeys,
            expectedFence,
          });
          if (!prior) throw new Error("已完成 generation claim 在权限重验时消失");
          const item = opened.context.itemByKey.get(prior[0]);
          if (!item) throw new Error("已完成 claim 不属于当前队列");
          assertClaimItemIdentity(item, prior[1], "已完成 claim 的资产输入身份已变化，禁止普通恢复");
          const pngSha256 = await assertCompletedFormalOutput({
            root,
            opened,
            item,
            state: prior[1],
            expectedPngSha256: options.expectedPngSha256,
          });
          if (options.verifyFenceInTransaction !== null
            && options.verifyFenceInTransaction !== undefined) {
            if (typeof options.verifyFenceInTransaction !== "function") {
              throw new TypeError("verifyFenceInTransaction must be a function");
            }
            await options.verifyFenceInTransaction(publicationAuthority);
          }
          return {
            item,
            state: prior[1],
            pngSha256,
            recoveryJournalEvidence,
          };
        },
      }),
    );
    return {
      context: opened,
      recovered: {
        ...claimResultIdentity(confirmed.state),
        assetName: confirmed.item.assetName,
        pngSha256: confirmed.pngSha256,
        recoveryJournalEvidence,
      },
      state: confirmed.state,
    };
  }
  if (!observed.candidate) return observed;

  const { item, receiptPaths, stagedPath } = observed.candidate;
  const [stagedSnapshot, evidence] = await Promise.all([
    readValidatedPngInfo(stagedPath),
    readImagegenPromptEvidence(receiptPaths.promptEvidencePath, { allowMissing: true }),
  ]);
  if (!stagedSnapshot || !evidence) {
    return { context: opened, recovered: null, state: observed.state };
  }
  const staged = { path: stagedPath, snapshot: stagedSnapshot };
  assertExpectedPngSha256(staged.snapshot, options.expectedPngSha256);
  const recoveryJournalEvidence = Object.freeze({
    stagedPath: staged.path,
    pngSha256: staged.snapshot.sha256,
  });
  const prepared = await preparePooledGenerationArtifacts({
    root,
    opened,
    item,
    state: observed.state,
    staged,
    evidence,
  });
  try {
    await options.maybeFault?.("before_recovery_final_commit", {
      item,
      state: observed.state,
      staged,
      evidence,
      prepared,
    });
    const committed = await withFinalProjectIntegrity(
      options.withProjectIntegrityClear,
      (publicationAuthority) => withQueueTransaction({
        context: opened,
        storage: opened.storage,
        executionId,
        slot,
        operation: async () => {
          const progress = await readProgress(
            opened.progressPath,
            opened.context.queue.routingFingerprint,
          );
          const claim = findSlotClaim({
            progress,
            executionId,
            slot,
            allowedKeys: opened.context.activeScopeKeys,
          });
          if (!claim || claim.state?.workerClaimFence?.claimId !== expectedFence.claimId) {
            const prior = findCompletedSlotClaim({
              progress,
              executionId,
              slot,
              allowedKeys: opened.context.activeScopeKeys,
              expectedFence,
            });
            if (!prior) throw new Error("恢复正式提交时 claim 已变化");
            const completedItem = opened.context.itemByKey.get(prior[0]);
            if (!completedItem) throw new Error("已完成 claim 不属于当前队列");
            assertClaimItemIdentity(
              completedItem,
              prior[1],
              "已完成 claim 的资产输入身份已变化，禁止普通恢复",
            );
            if (options.verifyFenceInTransaction !== null
              && options.verifyFenceInTransaction !== undefined) {
              if (typeof options.verifyFenceInTransaction !== "function") {
                throw new TypeError("verifyFenceInTransaction must be a function");
              }
              await options.verifyFenceInTransaction(publicationAuthority);
            }
            return {
              item: completedItem,
              state: prior[1],
              reused: true,
              pngSha256: await assertCompletedFormalOutput({
                root,
                opened,
                item: completedItem,
                state: prior[1],
                expectedPngSha256: options.expectedPngSha256,
              }),
              recoveryJournalEvidence,
              publication: {
                pngSha256: options.expectedPngSha256,
              },
            };
          }
          assertStoredClaimFence(expectedFence, claim.state);
          if (claim.key !== item.key) throw new Error("恢复正式提交时资产 claim 已变化");
          assertClaimItemIdentity(item, claim.state, "恢复正式提交时 claim 的资产输入身份已变化");
          if (options.verifyFenceInTransaction !== null
            && options.verifyFenceInTransaction !== undefined) {
            if (typeof options.verifyFenceInTransaction !== "function") {
              throw new TypeError("verifyFenceInTransaction must be a function");
            }
            await options.verifyFenceInTransaction(publicationAuthority);
          }
          const publication = await commitPooledGenerationArtifacts({
            root,
            opened,
            item,
            state: claim.state,
            progress,
            receiptPaths,
            staged,
            evidence,
            recordPoolFeedback,
            prepared,
            projectIntegrityVerified: true,
          });
          return {
            item,
            state: progress.items[item.key],
            reused: false,
            pngSha256: publication.pngSha256,
            recoveryJournalEvidence,
            publication,
          };
        },
      }),
    );
    return {
      context: opened,
      recovered: {
        ...claimResultIdentity(committed.state),
        assetName: committed.item.assetName,
        pngSha256: committed.publication?.pngSha256
          ?? assertExpectedPngSha256(committed.state.file, options.expectedPngSha256),
        recoveryJournalEvidence,
      },
      state: committed.state,
    };
  } finally {
    await discardPreparedPooledGenerationArtifacts(prepared).catch(() => {});
  }
};

const deterministicFinalizationFailure = (error) => (
  /(?:提示词证据|ImageGen 返回图片|输出 PNG|定稿 prompt|claim 已变化|不属于当前)/u.test(
    String(error?.message ?? ""),
  )
);

export const completeOrRecoverPooledImageGenerationWorkerInternal = async (
  options,
  { recordPoolFeedback = true, manageExecutionSession = true } = {},
) => {
  const recovery = await recoverGenerationClaim(options, {
    recordPoolFeedback,
    manageExecutionSession,
  });
  if (recovery.recovered) {
    return {
      context: recovery.context,
      result: { recovered: recovery.recovered },
    };
  }
  await options.maybeFault?.("after_recovery_before_settlement", {
    claimId: options.claimFence.claimId,
    executionId: options.executionId,
    slot: options.slot,
    settlement: "complete",
  });
  const completed = await finalize(options, { recordPoolFeedback, manageExecutionSession });
  return {
    context: completed.context,
    result: { completed: completed.result },
  };
};

export const failOrRecoverPooledImageGenerationWorkerInternal = async (
  options,
  { recordPoolFeedback = true, manageExecutionSession = true } = {},
) => {
  const recovery = await recoverGenerationClaim(options, {
    recordPoolFeedback,
    manageExecutionSession,
  });
  if (recovery.recovered) {
    return {
      context: recovery.context,
      result: { recovered: recovery.recovered },
    };
  }
  if (recovery.state.generatedImagePath) {
    try {
      const completed = await finalize({
        ...options,
        generatedPath: path.resolve(recovery.state.generatedImagePath),
      }, { recordPoolFeedback, manageExecutionSession });
      return {
        context: completed.context,
        result: { recovered: completed.result },
      };
    } catch (error) {
      if (!deterministicFinalizationFailure(error)) throw error;
    }
  }
  await options.maybeFault?.("after_recovery_before_settlement", {
    claimId: options.claimFence.claimId,
    executionId: options.executionId,
    slot: options.slot,
    settlement: "fail",
  });
  const failed = await failClaim(options, { recordPoolFeedback, manageExecutionSession });
  return {
    context: failed.context,
    result: { failed: failed.result },
  };
};

export const isolatePooledImageGenerationWorkerInternal = async (
  options,
  { recordPoolFeedback = false, manageExecutionSession = false } = {},
) => failClaim(
  { ...options, forceTerminal: true },
  { recordPoolFeedback, manageExecutionSession },
);
