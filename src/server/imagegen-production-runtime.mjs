import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { copyFile, readFile, rename, rm, stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

import {
  createQuarantinedResult,
  quarantinedResultSha256
} from './builtin-generation/quarantined-result-contract.mjs';
import { createImagegenIntegrityVerdictAuthority } from './imagegen-recovery/integrity-verdict-authority.mjs';
import {
  createDiscardedDiagnosticRetentionPort
} from './imagegen-recovery/discarded-diagnostic-retention.mjs';
import { createImagegenPersistenceRecoveryKernel } from './imagegen-recovery/persistence-recovery-kernel.mjs';
import { createImagegenRecoveryPort } from './imagegen-recovery/recovery-port.mjs';
import {
  createRecoveryPortDecision,
  normalizeRecoveryFenceV1,
  recoveryFenceV1Equals
} from './imagegen-recovery/contracts.mjs';
import {
  VERIFIED_CODEX_APP_SERVER_V0150_IMAGE_GENERATION_PROTOCOL,
  collectCodexAppServerV0150ImageGenerationEvidenceFromThreadRead
} from './codex-app-server/image-generation-evidence.mjs';
import {
  createTurnWithoutImageEvidence,
  normalizeGenerationControlFence
} from './imagegen-global-scheduler-contract.mjs';

const sha256File = async (file) => createHash('sha256').update(await readFile(file)).digest('hex');
const PNG_SHA256 = /^[0-9a-f]{64}$/u;

const completedReplayStagedEvidence = (claim, receipt) => {
  const entry = Array.isArray(claim?.phaseEvidence)
    ? claim.phaseEvidence.find((candidate) => candidate?.stableState === 'staged')
    : null;
  const summary = entry?.evidenceSummary;
  if (!summary || typeof summary !== 'object' || Array.isArray(summary)
    || Object.keys(summary).sort().join('\0') !== ['pngSha256', 'stagedPath'].join('\0')
    || typeof summary.stagedPath !== 'string' || !isAbsolute(summary.stagedPath)
    || !PNG_SHA256.test(summary.pngSha256)
    || summary.pngSha256 !== receipt?.pngSha256) {
    const error = new Error(
      'completed recovery claim lacks exact claim-scoped staged PNG evidence'
    );
    error.code = 'FORMAL_OUTPUT_HASH_CONFLICT';
    error.reasonCode = 'FORMAL_OUTPUT_HASH_CONFLICT';
    error.protectedRecovery = true;
    throw error;
  }
  return Object.freeze({
    stagedPath: summary.stagedPath,
    pngSha256: summary.pngSha256
  });
};

const completedReplayVerifiedEvidence = (claim) => {
  const entry = Array.isArray(claim?.phaseEvidence)
    ? claim.phaseEvidence.find((candidate) => candidate?.stableState === 'evidence_verified')
    : null;
  const summary = entry?.evidenceSummary;
  if (!summary || typeof summary !== 'object' || Array.isArray(summary)) {
    const error = new Error(
      'completed recovery claim lacks exact verified invocation evidence'
    );
    error.code = 'INVOCATION_RECEIPT_CONFLICT';
    error.reasonCode = 'INVOCATION_RECEIPT_CONFLICT';
    error.protectedRecovery = true;
    throw error;
  }
  return summary;
};

const fullFenceFor = (record) => normalizeRecoveryFenceV1({
  accountIdentityHash: record.fullFence.accountIdentityHash,
  projectRootIdentity: record.execution.projectRootIdentity,
  ...record.fence
});

const retryDecision = ({ detected, message, nextRetryAt }) => createRecoveryPortDecision({
  state: 'retry_wait',
  detected,
  message,
  nextRetryAt
});

export const createImagegenProductionRuntime = ({
  coordinator,
  codexAppServerManager,
  managedCodexWorkspace,
  projectIntegrityGate,
  resolveProjectRecord,
  integrityVerdictAuthority = createImagegenIntegrityVerdictAuthority(),
  now = () => new Date()
} = {}) => {
  if (!coordinator || typeof coordinator.listProjectClaims !== 'function'
    || typeof coordinator.withRecoveryPublicationAuthority !== 'function'
    || typeof coordinator.withQuarantinedRecoveryPublicationAuthority !== 'function'
    || typeof coordinator.acknowledgeRecoveryPublication !== 'function'
    || typeof coordinator.acknowledgeQuarantinedRecoveryPublication !== 'function'
    || typeof coordinator.activateDirectedRetry !== 'function'
    || typeof coordinator.retireQuarantinedRecoveryAuthority !== 'function'
    || typeof coordinator.releaseRecoveryClaim !== 'function'
    || typeof coordinator.setProjectAdmission !== 'function'
    || typeof coordinator.setProjectClaimingState !== 'function'
    || typeof coordinator.interruptProject !== 'function'
    || !codexAppServerManager
    || typeof codexAppServerManager.withAccountScopedClientAdmission !== 'function'
    || !managedCodexWorkspace || typeof managedCodexWorkspace.prepareClaimStaging !== 'function'
    || !projectIntegrityGate || typeof projectIntegrityGate.readProjectGate !== 'function'
    || typeof projectIntegrityGate.withProjectIntegrityClear !== 'function'
    || typeof resolveProjectRecord !== 'function' || typeof now !== 'function') {
    throw new TypeError('production ImageGen runtime dependencies are incomplete');
  }

  if (!integrityVerdictAuthority || typeof integrityVerdictAuthority.issue !== 'function'
    || typeof integrityVerdictAuthority.verify !== 'function') {
    throw new TypeError('integrityVerdictAuthority has an invalid contract');
  }
  const verdictAuthority = integrityVerdictAuthority;
  const discardedDiagnosticRetention = createDiscardedDiagnosticRetentionPort({
    managedCodexWorkspace
  });
  const contexts = (projectId, lane = null) => coordinator.listProjectClaims({
    projectId,
    lane
  }).filter((record) => record.authorities?.journal && record.authorities?.receipt)
    .map((record) => {
      const fullFence = fullFenceFor(record);
      return Object.freeze({
        fullFence,
        claimFence: record.fence,
        assetKey: record.claim.queueItemKey,
        quarantinedResult: record.quarantinedResult ?? null,
        releasedPublication: record.releasedPublication ?? null,
        journal: record.authorities.journal,
        receipt: record.authorities.receipt,
        integrityVerdictPort: verdictAuthority,
        submitter: Object.freeze({
          commitRecovered: async (input) => {
            let capacityReleased = false;
            let publicationAuthority = null;
            let terminalAuthority = null;
            const quarantinedResult = input.quarantinedResult
              ?? record.quarantinedResult
              ?? null;
            const quarantineAuthoritySha256 = quarantinedResult === null
              ? null
              : quarantinedResultSha256(quarantinedResult);
            const publicationResult = await record.port.commitRecovered({
              ...input,
              execution: record.execution,
              generatedImageRoot: record.generatedImagesRoot,
              sessionRoots: record.sessionRoots,
              // Engine preparation remains outside the authority locks. Only
              // its final lane transaction enters gate -> permit -> lane.
              withProjectIntegrityClear: async (laneOperation) => {
                const authorize = quarantinedResult === null
                  ? coordinator.withRecoveryPublicationAuthority
                  : coordinator.withQuarantinedRecoveryPublicationAuthority;
                const authorized = await authorize({
                  fullFence: record.fullFence,
                  receipt: input.receipt,
                  expectedPngSha256: input.staged.pngSha256,
                  ...(quarantinedResult === null ? {} : { quarantinedResult }),
                  operation: (authority) => {
                    publicationAuthority = authority;
                    return laneOperation(authority);
                  },
                  completePublication: (result) => record.authorities.journal.advanceStable(
                    record.fence,
                    'completed',
                    {
                      assetKey: record.claim.queueItemKey,
                      pngSha256: result.pngSha256,
                      publicationEvidence: result.publicationEvidence ?? null
                    }
                  )
                });
                capacityReleased = authorized.capacityReleased;
                terminalAuthority = authorized.terminalAuthority;
                return authorized.publicationResult;
              },
              verifyFenceInTransaction: async (observedFence, observedAuthority) => {
                const specialAuthority = quarantineAuthoritySha256 !== null
                  && observedAuthority?.publicationPermit?.quarantineAuthoritySha256
                    === quarantineAuthoritySha256
                  && observedAuthority?.quarantineAuthoritySha256
                    === quarantineAuthoritySha256
                  && observedAuthority?.recoveryFence
                  && recoveryFenceV1Equals(
                    fullFence,
                    observedAuthority.recoveryFence
                  );
                if (!observedAuthority || observedAuthority !== publicationAuthority
                  || observedAuthority.publicationPermit?.pngSha256
                    !== input.staged.pngSha256
                  || observedAuthority.accountIdentityHash
                    !== record.fullFence.accountIdentityHash
                  || (!specialAuthority
                    && observedAuthority.runtimeGeneration
                      !== record.fence.runtimeGeneration)) {
                  const error = new Error(
                    '恢复结果正式落库缺少当前 App Server account/runtime authority'
                  );
                  error.code = 'IMAGEGEN_RUNTIME_CHANGED_BEFORE_PUBLICATION';
                  error.reasonCode = 'RUNTIME_GENERATION_MISMATCH';
                  throw error;
                }
                return input.verifyFenceInTransaction(observedFence, observedAuthority);
              }
            });
            if (terminalAuthority === null) {
              throw new Error('recovery publication completed without terminal authority');
            }
            if (quarantinedResult === null) {
              await coordinator.acknowledgeRecoveryPublication({
                fullFence,
                terminalAuthority
              });
            }
            return Object.freeze({
              ...publicationResult,
              capacityReleased
            });
          },
          finalizeCompletedPublication: async ({ claim, receipt }) => {
            const staged = completedReplayStagedEvidence(claim, receipt);
            const evidenceSummary = completedReplayVerifiedEvidence(claim);
            const quarantinedResult = record.quarantinedResult ?? null;
            const quarantineAuthoritySha256 = quarantinedResult === null
              ? null
              : quarantinedResultSha256(quarantinedResult);
            const transactionFenceToken = Object.freeze({
              claimId: fullFence.claimId,
              completedReplay: true
            });
            let publicationAuthority = null;
            let authorizedPublication = null;
            let capacityReleased = false;
            let terminalAuthority = null;
            const settlement = await record.port.commitRecovered({
              execution: record.execution,
              fullFence,
              assetKey: record.claim.queueItemKey,
              receipt,
              staged,
              evidenceSummary,
              generatedImageRoot: record.generatedImagesRoot,
              sessionRoots: record.sessionRoots,
              // The worker prepares and hashes its claim-scoped evidence before
              // entering this wrapper. Only its final queue/pool transaction is
              // enclosed by project gate -> scheduler permit -> lane lock.
              withProjectIntegrityClear: async (laneOperation) => {
                const authorize = quarantinedResult === null
                  ? coordinator.withRecoveryPublicationAuthority
                  : coordinator.withQuarantinedRecoveryPublicationAuthority;
                const authorized = await authorize({
                  fullFence,
                  receipt,
                  expectedPngSha256: staged.pngSha256,
                  ...(quarantinedResult === null ? {} : { quarantinedResult }),
                  operation: (authority) => {
                    publicationAuthority = authority;
                    return laneOperation(authority);
                  }
                });
                authorizedPublication = authorized.publicationResult;
                capacityReleased = authorized.capacityReleased;
                terminalAuthority = authorized.terminalAuthority;
                return authorized.publicationResult;
              },
              verifyFenceInTransaction: async (observedFence, observedAuthority) => {
                const specialAuthority = quarantineAuthoritySha256 !== null
                  && observedAuthority?.publicationPermit?.quarantineAuthoritySha256
                    === quarantineAuthoritySha256
                  && observedAuthority?.quarantineAuthoritySha256
                    === quarantineAuthoritySha256
                  && observedAuthority?.recoveryFence
                  && recoveryFenceV1Equals(fullFence, observedAuthority.recoveryFence);
                if (!recoveryFenceV1Equals(fullFence, observedFence)
                  || !observedAuthority || observedAuthority !== publicationAuthority
                  || observedAuthority.accountIdentityHash !== fullFence.accountIdentityHash
                  || (!specialAuthority
                    && observedAuthority.runtimeGeneration !== fullFence.runtimeGeneration)
                  || observedAuthority.publicationPermit?.pngSha256 !== staged.pngSha256) {
                  const error = new Error(
                    'completed replay lost its exact App Server, permit, or ClaimFence authority'
                  );
                  error.code = 'IMAGEGEN_RUNTIME_CHANGED_BEFORE_PUBLICATION';
                  error.reasonCode = 'RUNTIME_GENERATION_MISMATCH';
                  error.protectedRecovery = true;
                  throw error;
                }
                return transactionFenceToken;
              }
            });
            if (settlement?.transactionFenceToken !== transactionFenceToken
              || settlement.pngSha256 !== staged.pngSha256
              || authorizedPublication?.pngSha256 !== staged.pngSha256
              || capacityReleased !== true
              || terminalAuthority === null) {
              const error = new Error(
                'completed replay did not prove its exact lane transaction and durable permit'
              );
              error.code = 'FORMAL_OUTPUT_HASH_CONFLICT';
              error.reasonCode = 'FORMAL_OUTPUT_HASH_CONFLICT';
              error.protectedRecovery = true;
              throw error;
            }
            if (quarantinedResult === null) {
              await coordinator.acknowledgeRecoveryPublication({
                fullFence,
                terminalAuthority
              });
            }
            return Object.freeze({
              publication: authorizedPublication,
              capacityReleased
            });
          },
          inspectPublication: (input) => record.port.inspectPublication(input),
          recheckQuarantined: async ({ claim, receipt, staged }) => {
            const publication = await record.port.inspectPublication({
              fullFence,
              claim,
              receipt
            });
            const resolved = publication?.state === 'not_completed'
              || (publication?.state === 'completed'
                && publication.pngSha256 === staged.pngSha256);
            return Object.freeze({
              resolved,
              fullFence,
              evidenceSummary: Object.freeze({
                state: publication?.state ?? 'unknown',
                pngSha256: publication?.pngSha256 ?? null,
                expectedPngSha256: staged.pngSha256
              })
            });
          }
        })
      });
    });

  const contextByClaimId = (projectId, claimId) => contexts(projectId).find(
    (context) => context.fullFence.claimId === claimId
  ) ?? null;

  const accountContextPort = Object.freeze({
    readCurrent: () => codexAppServerManager.withAccountScopedClientAdmission(
      async (_client, account) => Object.freeze({
        accountIdentityHash: account.accountIdentityHash,
        runtimeGeneration: account.runtimeGeneration
      })
    )
  });

  const evidencePort = Object.freeze({
    async readExact(input) {
      let savedPath = input.savedPath;
      let itemId = input.itemId;
      let invocationEvidence = Object.freeze({});
      if (input.receiptState !== 'image_recorded') {
        if (input.threadId === null || input.turnId === null || input.turnStartedAt === null) {
          return Object.freeze({
            state: 'not_ready',
            threadId: input.threadId,
            turnId: input.turnId,
            itemId: input.itemId,
            turnWithoutImageEvidence: null,
            candidates: Object.freeze([])
          });
        }
        let snapshot;
        try {
          snapshot = await codexAppServerManager.withAccountScopedClientAdmission(
            async (client, account) => {
              if (account.accountIdentityHash !== input.fullFence.accountIdentityHash
                || account.runtimeGeneration !== input.fullFence.runtimeGeneration) {
                const error = new Error('thread/read recovery crossed account/runtime identity');
                error.code = 'ACCOUNT_IDENTITY_HASH_MISMATCH';
                throw error;
              }
              return client.readThread(input.threadId, { includeTurns: true });
            }
          );
          invocationEvidence = collectCodexAppServerV0150ImageGenerationEvidenceFromThreadRead({
            threadId: input.threadId,
            turnId: input.turnId,
            itemId: input.itemId,
            threadReadResponse: snapshot,
            startedAtMs: Date.parse(input.imageStartedAt ?? input.turnStartedAt),
            completedAtMs: Math.max(
              Date.parse(input.imageStartedAt ?? input.turnStartedAt),
              now().getTime()
            ),
            protocolToken: VERIFIED_CODEX_APP_SERVER_V0150_IMAGE_GENERATION_PROTOCOL
          });
        } catch (error) {
          if (input.itemId === null
            && error?.code === 'CODEX_IMAGEGEN_EVIDENCE_TURN_TERMINATED_WITHOUT_IMAGE') {
            return Object.freeze({
              state: 'terminated_without_image',
              threadId: input.threadId,
              turnId: input.turnId,
              itemId: null,
              turnWithoutImageEvidence: createTurnWithoutImageEvidence({
                evidenceId: `recovery-no-image-${input.fullFence.claimId}`,
                source: 'app_server_turn_read',
                runtimeGeneration: input.fullFence.runtimeGeneration,
                threadId: input.threadId,
                turnId: input.turnId,
                terminalStatus: error.details.terminalStatus,
                verifiedAt: now().toISOString()
              }),
              candidates: Object.freeze([])
            });
          }
          if (error?.code === 'CODEX_IMAGEGEN_EVIDENCE_SNAPSHOT_NOT_TERMINAL'
            || error?.code === 'CODEX_IMAGEGEN_EVIDENCE_SNAPSHOT_INCOMPLETE') {
            return Object.freeze({
              state: 'active',
              threadId: input.threadId,
              turnId: input.turnId,
              itemId: input.itemId,
              turnWithoutImageEvidence: null,
              candidates: Object.freeze([])
            });
          }
          throw error;
        }
        itemId = invocationEvidence.itemId;
        savedPath = invocationEvidence.savedPath;
        if (invocationEvidence.status !== 'completed' || invocationEvidence.failure !== null
          || savedPath === null) {
          return Object.freeze({
            state: 'terminated_without_image',
            threadId: input.threadId,
            turnId: input.turnId,
            itemId,
            turnWithoutImageEvidence: null,
            candidates: Object.freeze([])
          });
        }
      }
      if (savedPath === null || input.threadId === null || input.turnId === null
        || itemId === null) {
        return Object.freeze({
          state: 'not_ready',
          threadId: input.threadId,
          turnId: input.turnId,
          itemId: input.itemId,
          turnWithoutImageEvidence: null,
          candidates: Object.freeze([])
        });
      }
      const pngSha256 = await sha256File(savedPath);
      return Object.freeze({
        state: 'ready',
        threadId: input.threadId,
        turnId: input.turnId,
        itemId,
        turnWithoutImageEvidence: null,
        candidates: Object.freeze([Object.freeze({
          threadId: input.threadId,
          turnId: input.turnId,
          itemId,
          savedPath,
          pngSha256,
          promptSha256: input.promptSha256,
          sourceImageFingerprint: structuredClone(input.sourceImageFingerprint),
          referenceFingerprints: structuredClone(input.referenceFingerprints),
          invocationEvidence
        })])
      });
    }
  });

  const stagingPath = async ({ fullFence, savedPath, expectedPngSha256 }) => {
    const staging = await managedCodexWorkspace.prepareClaimStaging({
      projectId: fullFence.projectId,
      lane: fullFence.lane,
      executionId: fullFence.executionId,
      claimId: fullFence.claimId
    });
    const target = join(staging.stagingPath, 'recovery-output.png');
    try {
      if (await sha256File(target) === expectedPngSha256) {
        return Object.freeze({ stagedPath: target, pngSha256: expectedPngSha256 });
      }
      const error = new Error('persisted recovery staging PNG conflicts with the exact receipt');
      error.code = 'PNG_SHA256_MISMATCH';
      throw error;
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    const temporary = `${target}.tmp-${randomUUID()}`;
    try {
      await copyFile(savedPath, temporary, fsConstants.COPYFILE_EXCL);
      const copiedSha256 = await sha256File(temporary);
      if (copiedSha256 !== expectedPngSha256) {
        const error = new Error('recovery source PNG changed while staging');
        error.code = 'PNG_SHA256_MISMATCH';
        throw error;
      }
      await rename(temporary, target);
    } finally {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
    return Object.freeze({ stagedPath: target, pngSha256: expectedPngSha256 });
  };
  const stagingPort = Object.freeze({
    stageExactPng: stagingPath,
    async verifyExactStagedPng({ stagedPath, expectedPngSha256 }) {
      const observed = await sha256File(stagedPath);
      if (observed !== expectedPngSha256) {
        const error = new Error('recovery staging PNG hash changed');
        error.code = 'PNG_SHA256_MISMATCH';
        throw error;
      }
      return Object.freeze({ stagedPath, pngSha256: observed });
    }
  });

  const kernel = createImagegenPersistenceRecoveryKernel({
    accountContextPort,
    evidencePort,
    stagingPort,
    capacityPort: Object.freeze({
      releaseClaim: (input) => coordinator.releaseRecoveryClaim(input)
    }),
    projectGatePort: projectIntegrityGate,
    now
  });

  const listQuarantinedResults = async ({ projectId }) => {
    const results = [];
    for (const context of contexts(projectId)) {
      const [claim, receipt] = await Promise.all([
        context.journal.inspect(context.claimFence),
        context.receipt.readSnapshot()
      ]);
      if (claim.state.overlay === 'integrity_blocked') {
        results.push(createQuarantinedResult({
          claimId: context.fullFence.claimId,
          executionId: context.fullFence.executionId,
          lane: context.fullFence.lane,
          assetKey: context.assetKey,
          reasonCode: claim.overlayDiagnostic.reasonCode,
          message: claim.overlayDiagnostic.message.slice(0, 500),
          generatedImagePath: receipt.savedPath,
          pngSha256: receipt.pngSha256,
          threadId: receipt.threadId,
          turnId: receipt.turnId,
          itemId: receipt.itemId,
          createdAt: claim.overlayDiagnostic.observedAt
        }));
      } else if (context.quarantinedResult !== null
        && context.releasedPublication?.outcome !== 'provider_success') {
        results.push(context.quarantinedResult);
      }
    }
    return Object.freeze(results);
  };

  const recoveryPort = createImagegenRecoveryPort({
    kernel,
    listRecoveryClaims: async ({ projectId }) => contexts(projectId),
    resolveRecoveryClaim: async ({ projectId, claimId }) => contextByClaimId(projectId, claimId),
    listQuarantinedResults,
    directedRetryPort: Object.freeze({
      async authorizeReplacement({ fullFence, assetKey, claim }) {
        if (fullFence.lane !== 'generation' || claim.queueItemKey !== assetKey) {
          const error = new Error('directed retry crossed the ordinary generation claim scope');
          error.code = 'IMAGEGEN_DIRECTED_RETRY_SCOPE_MISMATCH';
          throw error;
        }
        const claimId = randomUUID();
        const nonce = randomUUID();
        if (claimId === fullFence.claimId || nonce === fullFence.nonce || claimId === nonce) {
          const error = new Error('directed retry identity factory reused an old fence token');
          error.code = 'IMAGEGEN_DIRECTED_RETRY_IDENTITY_CONFLICT';
          throw error;
        }
        return Object.freeze({
          queueItemKey: assetKey,
          fence: Object.freeze({
            projectId: fullFence.projectId,
            lane: fullFence.lane,
            executionId: fullFence.executionId,
            slot: fullFence.slot,
            claimId,
            nonce,
            fenceEpoch: fullFence.fenceEpoch + 1,
            runtimeGeneration: fullFence.runtimeGeneration
          }),
          promptSha256: claim.promptSha256,
          sourceImageFingerprint: structuredClone(claim.sourceImageFingerprint),
          referenceFingerprints: structuredClone(claim.referenceFingerprints)
        });
      },
      activateReplacement: (input) => coordinator.activateDirectedRetry(input)
    }),
    retentionPort: discardedDiagnosticRetention,
    quarantineAuthorityPort: Object.freeze({
      acknowledgeRecovered: (input) => (
        coordinator.acknowledgeQuarantinedRecoveryPublication(input)
      ),
      retire: (input) => coordinator.retireQuarantinedRecoveryAuthority(input)
    }),
    projectGatePort: projectIntegrityGate,
    now
  });

  const projectScope = async ({ projectId, expectedExecutionId }) => {
    const active = coordinator.listProjectClaims({ projectId, lane: 'generation' });
    const matching = expectedExecutionId === null
      ? active[0] ?? null
      : active.find((record) => record.fence.executionId === expectedExecutionId) ?? null;
    const project = await resolveProjectRecord(projectId);
    return Object.freeze({
      projectRootIdentity: matching?.execution.projectRootIdentity ?? project.identity,
      projectId,
      lane: 'generation',
      executionId: matching?.fence.executionId ?? expectedExecutionId
    });
  };

  const forceCancellationDeadline = async ({ projectId, executionId }) => {
    const activeRecords = coordinator.listProjectClaims({
      projectId,
      executionId,
      lane: 'generation'
    }).filter((record) => record.retained !== true);
    const quarantinedResults = [];
    let isolatedWithoutImage = 0;
    for (const record of activeRecords) {
      const context = contextByClaimId(projectId, record.fence.claimId);
      if (context === null) {
        if (record.claim !== null) {
          await record.port.settleIsolated({
            execution: record.execution,
            slot: record.fence.slot,
            claimFence: record.fence,
            errorCode: 'CANCELLATION_PRE_AUTHORITY_DEADLINE'
          });
        }
        await coordinator.releaseRecoveryClaim({
          fullFence: fullFenceFor(record),
          state: 'no_trusted_image'
        });
        isolatedWithoutImage += 1;
        continue;
      }
      const receipt = await context.receipt.readSnapshot();
      await record.port.settleIsolated({
        execution: record.execution,
        slot: record.fence.slot,
        claimFence: record.fence,
        errorCode: 'CANCELLATION_EVIDENCE_INCOMPLETE'
      });
      const observedAt = now().toISOString();
      if (receipt.savedPath !== null && receipt.pngSha256 !== null) {
        const claim = await context.journal.inspect(context.claimFence);
        const blocked = claim.state.overlay === 'integrity_blocked'
          ? claim
          : await context.journal.applyOverlay(
              context.claimFence,
              'integrity_blocked',
              {
                reasonCode: 'CANCELLATION_EVIDENCE_INCOMPLETE',
                message: '取消期限已到，但已生成图片尚不能形成唯一、完整的正式证据。',
                observedAt
              }
            );
        const result = createQuarantinedResult({
          claimId: context.fullFence.claimId,
          executionId: context.fullFence.executionId,
          lane: context.fullFence.lane,
          assetKey: context.assetKey,
          reasonCode: blocked.overlayDiagnostic.reasonCode,
          message: blocked.overlayDiagnostic.message.slice(0, 500),
          generatedImagePath: receipt.savedPath,
          pngSha256: receipt.pngSha256,
          threadId: receipt.threadId,
          turnId: receipt.turnId,
          itemId: receipt.itemId,
          createdAt: blocked.overlayDiagnostic.observedAt
        });
        quarantinedResults.push(result);
        await coordinator.releaseRecoveryClaim({
          fullFence: context.fullFence,
          state: 'integrity_blocked',
          quarantinedResult: result
        });
      } else {
        const diagnostic = {
          reasonCode: 'CANCELLATION_EVIDENCE_INCOMPLETE',
          message: '取消期限已到，未取得可证明归属的图片；旧 claim 已退休且不会自动重试。',
          observedAt
        };
        await context.journal.retire(context.claimFence, diagnostic);
        await context.receipt.retire({
          identity: record.authorities.identity,
          reasonCode: diagnostic.reasonCode,
          message: diagnostic.message
        });
        await coordinator.releaseRecoveryClaim({
          fullFence: context.fullFence,
          state: 'no_trusted_image'
        });
        isolatedWithoutImage += 1;
      }
    }
    if (quarantinedResults.length > 0) {
      return createRecoveryPortDecision({
        state: 'integrity_blocked',
        detected: activeRecords.length,
        message: '取消期限已到；证据不完整的已生成图片已进入隔离区。',
        quarantinedResults
      });
    }
    return createRecoveryPortDecision({
      state: 'no_trusted_image',
      detected: isolatedWithoutImage,
      message: '取消期限已到；未取得可信图片的旧 claim 已退休，未重新生成。'
    });
  };

  const resolveGenerationControl = async ({
    projectId,
    expectedExecutionId = null,
    generationControlFence = null
  }) => {
    const scope = await projectScope({ projectId, expectedExecutionId });
    const controlFence = generationControlFence === null
      ? null
      : normalizeGenerationControlFence(generationControlFence);
    const admissionInput = ({ state, operationId }) => ({
      projectId,
      state,
      operationId: controlFence === null
        ? operationId
        : `${operationId}:r${controlFence.revision}`,
      ...(controlFence === null ? {} : { generationControlFence: controlFence })
    });
    const requireDesiredState = (desiredState) => {
      if (controlFence !== null && controlFence.desiredState !== desiredState) {
        const error = new Error(
          'generation control operation does not match the persisted desired state'
        );
        error.code = 'GENERATION_CONTROL_FENCE_MISMATCH';
        throw error;
      }
    };
    return Object.freeze({
      scope,
      async stopNewClaims({ operationId }) {
        requireDesiredState('cancelled');
        await coordinator.setProjectAdmission(admissionInput({
          state: 'cancelling',
          operationId
        }));
        return Object.freeze({ closed: true });
      },
      async reconcile({ mode, deadlineAt, observedAt }) {
        const cancelling = mode === 'cancel';
        requireDesiredState(cancelling ? 'cancelled' : 'paused');
        await coordinator.setProjectAdmission(admissionInput({
          state: cancelling ? 'cancelling' : 'paused',
          operationId: `${cancelling ? 'cancelling' : 'pausing'}:${projectId}:${scope.executionId ?? 'none'}`
        }));
        if (cancelling) {
          await coordinator.interruptProject({
            projectId,
            executionId: scope.executionId,
            reasonCode: 'USER_CANCELLED_GENERATION'
          });
        }
        const recovered = await recoveryPort.recoverProject({ projectId, attempt: 0 });
        if (recovered.projectIntegrityBlocked) {
          await coordinator.setProjectAdmission({
            projectId,
            state: 'project_integrity_blocked',
            operationId: `project-integrity-blocked:${projectId}:${scope.executionId ?? 'none'}`
          });
          return recovered;
        }
        let active = coordinator.listProjectClaims({
          projectId,
          executionId: scope.executionId,
          lane: 'generation'
        }).filter((record) => record.retained !== true
          && record.preparationState !== 'scheduler_queued').length;
        if (active > 0) {
          if (cancelling && Date.parse(observedAt) >= Date.parse(deadlineAt)) {
            const forced = await forceCancellationDeadline({
              projectId,
              executionId: scope.executionId
            });
            active = 0;
            if (forced.state === 'integrity_blocked') return forced;
            await coordinator.setProjectAdmission(admissionInput({
              state: 'cancelled',
              operationId: `cancelled:${projectId}:${scope.executionId ?? 'none'}`
            }));
            return forced;
          }
          return recovered.state === 'retry_wait'
            ? recovered
            : retryDecision({
                detected: Math.max(active, recovered.detected),
                message: cancelling
                  ? '正在安全结束旧出图任务；已停止领取新项目。'
                  : '正在暂停；已停止领取新项目并等待活动 claim 完成。',
                nextRetryAt: new Date(now().getTime() + 2_000).toISOString()
              });
        }
        if (cancelling) {
          await coordinator.setProjectAdmission(admissionInput({
            state: 'cancelled',
            operationId: `cancelled:${projectId}:${scope.executionId ?? 'none'}`
          }));
        }
        return recovered;
      },
      async resumeGeneration() {
        requireDesiredState('running');
        await coordinator.setProjectAdmission(admissionInput({
          state: 'open',
          operationId: `open:${projectId}:${scope.executionId ?? 'none'}`
        }));
        return true;
      }
    });
  };

  const recheckQuarantinedResult = (input) => recoveryPort.recheckQuarantinedResult({
    ...input,
    confirmed: true
  });
  const discardQuarantinedResult = (input) => recoveryPort.discardQuarantinedResult({
    ...input,
    confirmed: true
  });

  const galleryRecoveryOutcome = async (context, decision, record) => {
    const receipt = await context.receipt.readSnapshot();
    const batchId = record?.execution.batchId;
    if (typeof batchId !== 'string') {
      throw new Error('Gallery recovery context lacks its exact batch identity');
    }
    let recoveredOutput = null;
    if (decision.state === 'recovered') {
      const outputStat = await stat(receipt.savedPath);
      const source = receipt.sourceImageFingerprint;
      const references = receipt.referenceFingerprints;
      if (!source || typeof source.sha256 !== 'string' || !Number.isSafeInteger(source.size)
        || references.some((entry) => !entry || typeof entry.sha256 !== 'string'
          || !Number.isSafeInteger(entry.size))) {
        const error = new Error('Gallery recovery fingerprints are incomplete');
        error.code = 'REFERENCE_FINGERPRINT_CHANGED';
        throw error;
      }
      recoveredOutput = Object.freeze({
        savedPath: receipt.savedPath,
        output: Object.freeze({ sha256: receipt.pngSha256, size: outputStat.size }),
        source: Object.freeze({ sha256: source.sha256, size: source.size }),
        referenceFingerprints: Object.freeze(references.map((entry) => Object.freeze({
          sha256: entry.sha256,
          size: entry.size
        }))),
        promptEvidence: Object.freeze({
          expectedPromptSha256: receipt.promptSha256,
          observedPromptSha256: receipt.promptSha256,
          evidenceSha256: createHash('sha256').update(JSON.stringify({
            claimId: context.fullFence.claimId,
            promptSha256: receipt.promptSha256,
            pngSha256: receipt.pngSha256
          })).digest('hex')
        })
      });
    }
    return Object.freeze({
      outcome: decision.state,
      projectRootIdentity: context.fullFence.projectRootIdentity,
      projectId: context.fullFence.projectId,
      lane: context.fullFence.lane,
      executionId: context.fullFence.executionId,
      slot: context.fullFence.slot,
      claimId: context.fullFence.claimId,
      nonce: context.fullFence.nonce,
      fenceEpoch: context.fullFence.fenceEpoch,
      runtimeGeneration: context.fullFence.runtimeGeneration,
      claimFence: context.claimFence,
      batchId,
      imageId: context.assetKey,
      nextRetryAt: decision.state === 'retry_wait' ? decision.nextRetryAt : null,
      message: decision.message,
      ...(recoveredOutput === null ? {} : { recoveredOutput })
    });
  };

  return Object.freeze({
    recoverProject: recoveryPort.recoverProject,
    recheckQuarantinedResult,
    discardQuarantinedResult,
    resolveGenerationControl,
    async reconcileGallerySnapshot({ projectId, batches, consume }) {
      const batchIds = new Set(batches.map((batch) => batch.batchId));
      const pendingContexts = contexts(projectId).map((context) => ({
        context,
        record: coordinator.listProjectClaims({
          projectId,
          executionId: context.fullFence.executionId,
          lane: context.fullFence.lane
        }).find((record) => record.fence.claimId === context.fullFence.claimId) ?? null
      })).filter(({ context, record }) => (
        ['gallery-revision', 'gallery-derivation'].includes(context.fullFence.lane)
        && record?.preparationState === 'protected_recovery'
        && batchIds.has(record.execution.batchId)
      ));
      for (const { context, record } of pendingContexts) {
        const decision = await kernel.recoverClaim(context, { attempt: 0 });
        await consume(await galleryRecoveryOutcome(context, decision, record));
      }
    },
    async consumeGalleryRecovery(outcome) {
      return Object.freeze({
        outcome,
        submission: outcome.outcome === 'recovered'
          ? Object.freeze({ imageId: outcome.imageId, committed: true })
          : null
      });
    }
  });
};
