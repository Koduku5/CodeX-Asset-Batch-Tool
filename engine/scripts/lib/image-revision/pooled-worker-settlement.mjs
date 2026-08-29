import path from "node:path";

import {
  cleanText,
  readValidatedPngInfo,
  writeJsonAtomic,
} from "../pipeline_runtime.mjs";
import {
  IMAGEGEN_PROMPT_EVIDENCE_VERSION,
  completeRecoveryImagegenPromptEvidence,
  collectImagegenPromptEvidence,
  readImagegenPromptEvidence,
  writeImagegenPromptEvidence,
} from "../imagegen-prompt-evidence.mjs";
import { recordImagegenPoolFailure } from "../imagegen-pool-state.mjs";
import { stageImagegenOutput } from "../imagegen-output-staging.mjs";
import { recordImagegenFinalizationError } from "../imagegen-finalization-diagnostic.mjs";
import { MAX_IMAGE_REVISION_ATTEMPTS } from "./constants.mjs";
import { readImageRevisionProgress } from "./progress-contracts.mjs";
import { getImageRevisionPaths, resolveRevisionOutputPath } from "./paths.mjs";
import { readImageRevisionQueue } from "./queue-store.mjs";
import {
  commitPooledRevisionArtifacts,
  discardPreparedPooledRevisionArtifacts,
  preparePooledRevisionArtifacts,
} from "./pooled-finalization.mjs";
import {
  claimPaths,
  findSlotClaim,
  withPoolTransaction,
} from "./pooled-worker-runtime.mjs";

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
    throw formalOutputHashConflict("Gallery 正式输出不存在或不是有效 PNG，禁止完成恢复");
  }
  if (expectedPngSha256 === null || expectedPngSha256 === undefined) {
    return snapshot.sha256;
  }
  if (!PNG_SHA256.test(expectedPngSha256)) {
    throw new TypeError("expectedPngSha256 must be a lowercase SHA-256 digest");
  }
  if (snapshot?.sha256 !== expectedPngSha256) {
    throw formalOutputHashConflict(
      "Gallery ImageGen 输出 PNG 与官方回执 SHA-256 不一致，禁止正式落库"
    );
  }
  return snapshot.sha256;
};

const assertCompletedFormalOutput = async ({ paths, item, state, expectedPngSha256 }) => {
  const output = resolveRevisionOutputPath(paths, item.outputPath);
  const snapshot = await readValidatedPngInfo(output.absolute);
  const recorded = state?.file;
  if (!snapshot || !recorded
    || snapshot.sha256 !== recorded.sha256
    || snapshot.size !== recorded.size
    || snapshot.width !== recorded.width
    || snapshot.height !== recorded.height) {
    throw formalOutputHashConflict(
      "已完成 Gallery claim 的正式 PNG 与不可变进度证据不一致"
    );
  }
  return assertExpectedPngSha256(snapshot, expectedPngSha256);
};

const withFinalProjectIntegrity = async (wrapper, operation) => {
  if (wrapper === null || wrapper === undefined) {
    const error = new Error("Gallery 正式落库缺少 server-owned project integrity gate");
    error.code = "PROJECT_INTEGRITY_GATE_REQUIRED";
    error.reasonCode = "PROJECT_INTEGRITY_GATE_REQUIRED";
    throw error;
  }
  if (typeof wrapper !== "function") {
    throw new TypeError("withProjectIntegrityClear must be a function");
  }
  return wrapper(operation);
};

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
    const observed = await withPoolTransaction({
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
            recovered: {
              ...claimResultIdentity(prior[1]),
              assetName: item.assetName,
              pngSha256: assertExpectedPngSha256(
                prior[1].file,
                normalized.expectedPngSha256,
              ),
            },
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
        return {
          recovered: null,
          state: { ...claim.state },
          candidate: Object.freeze({ item, selectedLane, artifacts, stagedPath }),
        };
      },
    });
    if (observed.recovered) {
      const artifacts = claimPaths(paths, observed.state.workerReceiptNonce);
      const stagedPath = path.join(artifacts.claimRoot, "generated-output.png");
      const stagedSnapshot = await readValidatedPngInfo(stagedPath);
      const recoveryJournalEvidence = stagedSnapshot
        ? Object.freeze({
            stagedPath,
            pngSha256: assertExpectedPngSha256(
              stagedSnapshot,
              normalized.expectedPngSha256,
            ),
          })
        : null;
      const confirmed = await withFinalProjectIntegrity(
        normalized.withProjectIntegrityClear,
        (publicationAuthority) => withPoolTransaction({
          paths,
          executionId,
          slot,
          operation: async () => {
            const [queue, progress] = await Promise.all([
              readImageRevisionQueue(paths),
              readImageRevisionProgress(paths),
            ]);
            const prior = findCompletedRevisionClaim({ progress, expectedFence });
            if (!prior) throw new Error("已完成 Gallery claim 在权限重验时消失");
            const item = queue.items.find((candidate) => candidate.imageId === prior[0]);
            if (!item || item.batchId !== batchId
              || prior[1].batchId !== item.batchId
              || prior[1].inputFingerprint !== item.inputFingerprint
              || prior[1].sourceSha256 !== item.sourceSha256
              || prior[1].outputPath !== item.outputPath) {
              throw new Error("已完成 Gallery claim 的资产输入身份已变化，禁止恢复");
            }
            const selectedLane = await laneRuntime({
              paths,
              queue,
              batchId: item.batchId,
              fallbackConcurrency: concurrency,
            });
            normalizeRequiredClaimFence(normalized, canonicalLane(selectedLane.lane));
            const pngSha256 = await assertCompletedFormalOutput({
              paths,
              item,
              state: prior[1],
              expectedPngSha256: normalized.expectedPngSha256,
            });
            if (normalized.verifyFenceInTransaction !== null
              && normalized.verifyFenceInTransaction !== undefined) {
              if (typeof normalized.verifyFenceInTransaction !== "function") {
                throw new TypeError("verifyFenceInTransaction must be a function");
              }
              await normalized.verifyFenceInTransaction(publicationAuthority);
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

    const { item, selectedLane, artifacts, stagedPath } = observed.candidate;
    const [stagedSnapshot, evidence] = await Promise.all([
      readValidatedPngInfo(stagedPath),
      readImagegenPromptEvidence(artifacts.promptEvidencePath, { allowMissing: true }),
    ]);
    if (!stagedSnapshot || !evidence) {
      return { recovered: null, state: observed.state };
    }
    const staged = { path: stagedPath, snapshot: stagedSnapshot };
    assertExpectedPngSha256(staged.snapshot, normalized.expectedPngSha256);
    const recoveryJournalEvidence = Object.freeze({
      stagedPath: staged.path,
      pngSha256: staged.snapshot.sha256,
    });
    const prepared = await preparePooledRevisionArtifacts({
      paths,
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
        (publicationAuthority) => withPoolTransaction({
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
              if (!prior) throw new Error("图库恢复正式提交时 claim 已变化");
              const completedItem = queue.items.find((candidate) => candidate.imageId === prior[0]);
              if (!completedItem || completedItem.batchId !== batchId) {
                throw new Error("已完成图库 claim 不属于当前批次");
              }
              const currentLane = await laneRuntime({
                paths,
                queue,
                batchId: completedItem.batchId,
                fallbackConcurrency: concurrency,
              });
              normalizeRequiredClaimFence(normalized, canonicalLane(currentLane.lane));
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
                  paths,
                  item: completedItem,
                  state: prior[1],
                  expectedPngSha256: normalized.expectedPngSha256,
                }),
                recoveryJournalEvidence,
                publication: {
                  pngSha256: normalized.expectedPngSha256,
                },
              };
            }
            assertStoredClaimFence(expectedFence, claim.state);
            const currentItem = queue.items.find((candidate) => candidate.imageId === claim.imageId);
            if (!currentItem || currentItem.imageId !== item.imageId
              || currentItem.batchId !== batchId
              || currentItem.inputFingerprint !== item.inputFingerprint) {
              throw new Error("图库恢复正式提交时资产身份已变化");
            }
            const currentLane = await laneRuntime({
              paths,
              queue,
              batchId: currentItem.batchId,
              fallbackConcurrency: concurrency,
            });
            normalizeRequiredClaimFence(normalized, canonicalLane(currentLane.lane));
            if (canonicalLane(currentLane.lane) !== canonicalLane(selectedLane.lane)) {
              throw new Error("图库恢复正式提交时 lane 已变化");
            }
            if (options.verifyFenceInTransaction !== null
              && options.verifyFenceInTransaction !== undefined) {
              if (typeof options.verifyFenceInTransaction !== "function") {
                throw new TypeError("verifyFenceInTransaction must be a function");
              }
              await options.verifyFenceInTransaction(publicationAuthority);
            }
            const publication = await commitPooledRevisionArtifacts({
              paths,
              item: currentItem,
              state: claim.state,
              progress,
              staged,
              evidence,
              configuredConcurrency: currentLane.configuredConcurrency,
              poolStatePath: currentLane.poolStatePath,
              poolStateOptions: currentLane.poolStateOptions,
              recordPoolFeedback,
              prepared,
              projectIntegrityVerified: true,
            });
            return {
              item: currentItem,
              state: progress.items[currentItem.imageId],
              reused: false,
              pngSha256: publication.pngSha256,
              recoveryJournalEvidence,
              publication,
            };
          },
        }),
      );
      return {
        recovered: {
          ...claimResultIdentity(committed.state),
          assetName: committed.item.assetName,
          pngSha256: committed.publication?.pngSha256
            ?? assertExpectedPngSha256(committed.state.file, normalized.expectedPngSha256),
          recoveryJournalEvidence,
        },
        state: committed.state,
      };
    } finally {
      await discardPreparedPooledRevisionArtifacts(prepared).catch(() => {});
    }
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
    const normalized = requireExactSettlementClaim(options);
    if (typeof normalized.batchId === "string") {
      const recovery = await recoverPooledImageRevisionClaimInternal(normalized, {
        recordPoolFeedback,
      });
      if (recovery.recovered) return recovery.recovered;
    }
    const {
      root,
      executionId,
      slot,
      concurrency,
      claimFence: expectedFence,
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
    } = normalized;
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
    let publication = null;
    let recoveryJournalEvidence = null;
    try {
      const staged = await stageImagegenOutput({
        cacheRoot: journal.paths.revisionCacheDir,
        claimRoot: claimSpecificPaths.claimRoot,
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
            claimType: "revision",
            claimId: journal.item.imageId,
            nonce: journal.state.workerReceiptNonce,
            expectedPrompt: journal.item.effectivePrompt,
            generatedImageRoot,
            sessionRoots,
          })
        : completeRecoveryImagegenPromptEvidence({
            evidence: recoveryPromptEvidence,
            expectedPrompt: journal.item.effectivePrompt,
            expectedPromptSha256: recoveryExpectedPromptSha256,
          });
      phase = "write_prompt_evidence";
      await writeImagegenPromptEvidence({
        evidenceRoot: claimSpecificPaths.claimRoot,
        evidencePath: claimSpecificPaths.promptEvidencePath,
        evidence,
      });
      const prepared = await preparePooledRevisionArtifacts({
        paths: journal.paths,
        item: journal.item,
        state: journal.state,
        staged,
        evidence,
      });
      try {
        await maybeFault("before_final_commit", { journal, staged, evidence, prepared });
        phase = "commit";
        publication = await withFinalProjectIntegrity(withProjectIntegrityClear, (publicationAuthority) => (
          withPoolTransaction({
            paths: journal.paths,
            executionId,
            slot,
            operation: async () => {
              const [queue, progress] = await Promise.all([
                readImageRevisionQueue(journal.paths),
                readImageRevisionProgress(journal.paths),
              ]);
              const current = findSlotClaim(progress, executionId, slot);
              if (!current || current.imageId !== journal.item.imageId) {
                throw new Error("图库完成提交时槽位 claim 已变化");
              }
              assertStoredClaimFence(expectedFence, journal.state);
              assertStoredClaimFence(expectedFence, current.state);
              const currentItem = queue.items.find(
                (candidate) => candidate.imageId === current.imageId,
              );
              if (!currentItem
                || currentItem.batchId !== journal.item.batchId
                || currentItem.inputFingerprint !== journal.item.inputFingerprint
                || currentItem.sourceSha256 !== journal.item.sourceSha256
                || currentItem.sourceSize !== journal.item.sourceSize
                || currentItem.outputPath !== journal.item.outputPath) {
                throw new Error("图库完成提交时队列资产身份已变化");
              }
              const currentLane = await laneRuntime({
                paths: journal.paths,
                queue,
                batchId: currentItem.batchId,
                fallbackConcurrency: concurrency,
              });
              normalizeRequiredClaimFence(
                { ...options, claimFence: expectedFence },
                canonicalLane(currentLane.lane),
              );
              if (canonicalLane(currentLane.lane) !== canonicalLane(lane.lane)) {
                throw new Error("图库完成提交时 lane 已变化");
              }
              if (verifyFenceInTransaction !== null) {
                if (typeof verifyFenceInTransaction !== "function") {
                  throw new TypeError("verifyFenceInTransaction must be a function");
                }
                await verifyFenceInTransaction(publicationAuthority);
              }
              const committed = await commitPooledRevisionArtifacts({
                paths: journal.paths,
                item: currentItem,
                state: current.state,
                progress,
                staged,
                evidence,
                configuredConcurrency: currentLane.configuredConcurrency,
                poolStatePath: currentLane.poolStatePath,
                poolStateOptions: currentLane.poolStateOptions,
                recordPoolFeedback,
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
        await discardPreparedPooledRevisionArtifacts(prepared).catch(() => {});
      }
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
    return {
      ...claimResultIdentity(journal.state),
      assetName: journal.item.assetName,
      pngSha256: publication.pngSha256,
      recoveryJournalEvidence,
    };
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
