import {
  ImagegenProductionCoordinatorError,
  SHA256,
  claimKey,
  frozenClone,
  normalizeAccountContext,
  requirePinAdapter,
  safeError
} from './imagegen-production-coordinator-contracts.mjs';
import { buildManagedThreadTitle } from './managed-codex-workspace/thread-display.mjs';
import { createImagegenTurnInterruptor } from './codex-app-server/imagegen-turn-interruptor.mjs';
import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

export const createImagegenProductionGrantController = ({
  manager,
  workspaceRoot,
  managedCodexThreadStartCoordinator,
  runAppServerAttempt,
  createPinAdapter,
  readTrustedTerminalOutcome,
  readNow,
  isClosed,
  setLastError,
  setLastWarning,
  findClaim,
  listClaims,
  removeClaim,
  finishExecutionSlot,
  claimNext,
  shouldClaimNext = () => true,
  withProjectIntegrityClear = async (_record, accountContext, operation) => (
    operation(accountContext)
  ),
  blockProjectIntegrity = async () => false,
  createInterruptor = createImagegenTurnInterruptor,
  createInterruptDispatchId = randomUUID
}) => {
  const grantFlights = new Map();
  const interruptFlights = new Map();
  let orphanedGrant = null;

  const threadTitle = (record, state) => buildManagedThreadTitle({
    projectName: record.execution.projectName ?? record.execution.projectId,
    projectId: record.execution.projectId,
    lane: record.fence.lane,
    assetLabel: record.claim.queueItemKey,
    state
  });

  const advanceJournalTo = async (record, states, summary) => {
    for (const state of states) {
      await record.authorities.journal.advanceStable(record.fence, state, {
        ...summary,
        state
      });
    }
  };

  const advancePublicationJournal = async ({ record, attempt, receipt, publication }) => {
    const staged = publication?.recoveryJournalEvidence;
    if (typeof record.authorities.journal.advanceStableSequence !== 'function'
      || !staged || typeof staged !== 'object' || Array.isArray(staged)
      || Object.keys(staged).sort().join('\0') !== ['pngSha256', 'stagedPath'].join('\0')
      || typeof staged.stagedPath !== 'string' || !isAbsolute(staged.stagedPath)
      || staged.pngSha256 !== receipt.pngSha256
      || !SHA256.test(staged.pngSha256)
      || !record.staged || !SHA256.test(record.staged.promptSha256)
      || !Array.isArray(record.staged.referenceFingerprints)) {
      const error = new ImagegenProductionCoordinatorError(
        'IMAGEGEN_PUBLICATION_JOURNAL_EVIDENCE_REQUIRED',
        '正式落库未返回可由 RecoveryPort 重放的真实阶段证据'
      );
      error.protectedRecovery = true;
      throw error;
    }
    const stagedSummary = Object.freeze({
      stagedPath: staged.stagedPath,
      pngSha256: staged.pngSha256
    });
    await record.authorities.journal.advanceStableSequence(record.fence, [
      Object.freeze({ state: 'staged', evidenceSummary: stagedSummary }),
      Object.freeze({
        state: 'evidence_verified',
        evidenceSummary: Object.freeze({
          threadId: attempt.threadId,
          turnId: attempt.turnId,
          itemId: attempt.itemId,
          promptSha256: record.staged.promptSha256,
          sourceImageFingerprint: record.staged.sourceImageFingerprint,
          referenceFingerprints: record.staged.referenceFingerprints,
          ...stagedSummary
        })
      }),
      Object.freeze({
        state: 'publishing',
        evidenceSummary: Object.freeze({
          assetKey: record.claim.queueItemKey,
          ...stagedSummary
        })
      }),
      Object.freeze({
        state: 'completed',
        evidenceSummary: Object.freeze({
          assetKey: record.claim.queueItemKey,
          pngSha256: staged.pngSha256,
          publicationEvidence: publication.publicationEvidence ?? null
        })
      })
    ]);
  };

  const reportPinWarnings = (warnings) => {
    const observed = warnings.filter(Boolean);
    if (observed.length === 0) return;
    setLastWarning(Object.freeze({
      code: 'CODEX_MANAGED_THREAD_PIN_WARNING',
      message: '托管线程置顶操作失败；业务执行、ClaimFence 和落库不受影响',
      nonBlocking: true,
      pinWarnings: frozenClone(observed)
    }));
  };

  const routeGrants = (grants, scheduler, accountContext) => {
    if (!Array.isArray(grants)) {
      throw new TypeError('scheduler mutation did not return a grants array');
    }
    // Scheduler mutations persist grants before returning them. Once shutdown
    // begins, those exact reservations remain recovery-owned and must not
    // start another App Server attempt in this process.
    if (isClosed()) return;
    for (const grant of grants) {
      const key = claimKey(grant.identity);
      const record = findClaim(key);
      if (!record) {
        orphanedGrant = Object.freeze({
          observedAt: readNow().toISOString(),
          accountIdentityHash: accountContext.accountIdentityHash,
          reservationToken: grant.reservationToken,
          identity: frozenClone(grant.identity)
        });
        setLastError(Object.freeze({
          code: 'IMAGEGEN_ORPHANED_GRANT_RECOVERY_REQUIRED',
          message: '持久化 scheduler grant 没有当前进程 claim owner；已保留容量等待恢复',
          protectedRecovery: true
        }));
        continue;
      }
      if (grantFlights.has(grant.reservationToken) || !shouldClaimNext(record)) continue;
      record.preparationState = 'app_server_running';
      const flight = launchGrant({ record, grant, scheduler, accountContext })
        .catch((error) => {
          record.preparationState = 'protected_recovery';
          record.preparationError = safeError(error);
          setLastError(safeError(error));
        })
        .finally(() => {
          if (grantFlights.get(grant.reservationToken) === flight) {
            grantFlights.delete(grant.reservationToken);
          }
        });
      grantFlights.set(grant.reservationToken, flight);
    }
  };

  const exactSettlement = async ({ scheduler, grant, boundIdentity, outcome }) => {
    if (typeof scheduler.settleReservation !== 'function') {
      throw new ImagegenProductionCoordinatorError(
        'IMAGEGEN_SCHEDULER_SETTLEMENT_UNSUPPORTED',
        '账号级 scheduler 不支持带可信 provider outcome 的原子结算'
      );
    }
    return scheduler.settleReservation({
      reservationToken: grant.reservationToken,
      identity: boundIdentity,
      // The scheduler owns the grant's feedback epoch and validates it
      // against the persisted reservation. Callers classify only a trusted
      // terminal provider outcome; they cannot forge or advance the epoch.
      outcome
    });
  };

  const continueOrDrainTerminalSlot = async ({
    record,
    client,
    pinAdapter,
    accountContext,
    scheduler,
    result,
    slotAlreadyDrained = false
  }) => {
    if (slotAlreadyDrained) return;
    if (!isClosed() && shouldClaimNext(record)) {
      try {
        await claimNext({
          port: record.port,
          execution: record.execution,
          executionKey: record.executionKey,
          slot: record.fence.slot,
          client,
          pinAdapter,
          accountContext,
          scheduler
        });
      } catch (error) {
        error.protectedRecovery = true;
        setLastError(safeError(error));
      }
      return;
    }
    await finishExecutionSlot({
      port: record.port,
      execution: record.execution,
      executionKey: record.executionKey,
      slot: record.fence.slot,
      result
    });
  };

  const settleDeterministicPreTurnFailure = async ({ record, grant, scheduler, error, accountContext }) => {
    const aborted = await scheduler.abortUnboundReservation({
      reservationToken: grant.reservationToken,
      admissionIdentity: grant.identity,
      reasonCode: typeof error?.code === 'string' ? error.code : 'IMAGEGEN_PRE_TURN_FAILURE'
    });
    routeGrants(aborted.grants, scheduler, accountContext);
    await record.port.settleFailed({
      execution: record.execution,
      slot: record.fence.slot,
      claimFence: record.fence,
      errorCode: typeof error?.code === 'string' ? error.code : 'PRE_TURN_FAILURE'
    });
    await record.authorities.journal.applyOverlay(record.fence, 'failed_retryable', {
      reasonCode: typeof error?.code === 'string' ? error.code : 'IMAGEGEN_PRE_TURN_FAILURE',
      message: String(error?.message || error).slice(0, 2_000),
      observedAt: readNow().toISOString()
    });
    removeClaim(claimKey(grant.identity));
    await finishExecutionSlot({
      port: record.port,
      execution: record.execution,
      executionKey: record.executionKey,
      slot: record.fence.slot,
      result: Object.freeze({ done: true, failed: true })
    });
  };

  const settleTrustedProviderFailure = async ({
    error,
    record,
    grant,
    scheduler,
    boundIdentity,
    accountContext,
    client,
    pinAdapter
  }) => {
    const trusted = readTrustedTerminalOutcome(error);
    if (trusted === null) return false;
    if (trusted.outcome !== 'provider_rate_limit'
      || boundIdentity.threadId === null || boundIdentity.turnId === null
      || boundIdentity.itemId === null
      || trusted.threadId !== boundIdentity.threadId
      || trusted.turnId !== boundIdentity.turnId
      || trusted.itemId !== boundIdentity.itemId
      || typeof error.finalize !== 'function'
      || typeof error.disposeTurnObservers !== 'function') {
      throw new ImagegenProductionCoordinatorError(
        'IMAGEGEN_TRUSTED_TERMINAL_IDENTITY_CONFLICT',
        '可信 provider 终态与 scheduler exact invocation identity 不一致'
      );
    }
    const observedAt = readNow().toISOString();
    await record.port.settleFailed({
      execution: record.execution,
      slot: record.fence.slot,
      claimFence: record.fence,
      errorCode: 'PROVIDER_RATE_LIMIT'
    });
    await record.authorities.receipt.retire({
      identity: record.authorities.identity,
      reasonCode: 'CODEX_IMAGEGEN_PROVIDER_USAGE_LIMIT',
      message: '官方 App Server 证明本次 ImageGen 因 provider usage limit 未生成图片'
    });
    await record.authorities.journal.retire(record.fence, {
      reasonCode: 'CODEX_IMAGEGEN_PROVIDER_USAGE_LIMIT',
      message: '官方 App Server exact item 终态证明本次未生成图片',
      observedAt
    });
    const slotDrainedBeforeSettlement = isClosed();
    if (slotDrainedBeforeSettlement) {
      await finishExecutionSlot({
        port: record.port,
        execution: record.execution,
        executionKey: record.executionKey,
        slot: record.fence.slot,
        result: Object.freeze({ done: true, providerRateLimit: true })
      });
    }
    const released = await exactSettlement({
      scheduler,
      grant,
      boundIdentity,
      outcome: trusted.outcome
    });
    routeGrants(released.grants, scheduler, accountContext);
    const cleanupErrors = [];
    await error.disposeTurnObservers().catch((cleanupError) => {
      cleanupErrors.push(safeError(cleanupError));
    });
    const finalized = await error.finalize({
      terminalName: threadTitle(record, 'cancelled'),
      businessCommitted: true,
      capacityReleased: true
    }).catch((cleanupError) => {
      cleanupErrors.push(safeError(cleanupError));
      return Object.freeze({ cleanupComplete: false, cleanupErrors: [] });
    });
    reportPinWarnings([
      error.pinWarning,
      ...(Array.isArray(finalized?.pinWarnings) ? finalized.pinWarnings : [])
    ]);
    removeClaim(claimKey(grant.identity));
    await continueOrDrainTerminalSlot({
      record,
      client,
      pinAdapter,
      accountContext,
      scheduler,
      result: Object.freeze({ done: true, providerRateLimit: true }),
      slotAlreadyDrained: slotDrainedBeforeSettlement
    });
    if (!isClosed()) {
      const next = await scheduler.dispatch({
        runtimeGeneration: accountContext.runtimeGeneration
      });
      routeGrants(next.grants, scheduler, accountContext);
    }
    if (cleanupErrors.length > 0 || finalized?.cleanupComplete !== true) {
      setLastError(Object.freeze({
        code: 'IMAGEGEN_MANAGED_THREAD_CLEANUP_FAILED',
        message: 'provider 终态已落库且容量已释放，但托管线程未完成安全归档',
        protectedRecovery: true,
        cleanupErrors: Object.freeze([
          ...cleanupErrors,
          ...(Array.isArray(finalized?.cleanupErrors) ? finalized.cleanupErrors : [])
        ])
      }));
    }
    return true;
  };

  async function launchGrant({ record, grant, scheduler, accountContext }) {
    return manager.withAccountScopedClientAdmission(async (client, rawCurrentAccount) => {
      if (isClosed()) return;
      const currentAccount = normalizeAccountContext(rawCurrentAccount);
      if (currentAccount.accountIdentityHash !== accountContext.accountIdentityHash
        || currentAccount.runtimeGeneration !== accountContext.runtimeGeneration) {
        const error = new ImagegenProductionCoordinatorError(
          'IMAGEGEN_RUNTIME_CHANGED_AFTER_GRANT',
          'App Server account/runtime 在 reservation 后发生变化，保留 claim 等待恢复'
        );
        error.protectedRecovery = true;
        throw error;
      }
      const pinAdapter = requirePinAdapter(createPinAdapter(client, currentAccount));
      let boundIdentity = grant.identity;
      record.reservationToken = grant.reservationToken;
      record.schedulerIdentity = boundIdentity;
      let attempt = null;
      let receiptSnapshot = null;
      try {
        attempt = await runAppServerAttempt({
          client,
          pinAdapter,
          managedCwd: workspaceRoot,
          managedCodexThreadStartCoordinator,
          claimIdentity: record.authorities.identity,
          receiptStore: record.authorities.receipt,
          activeName: threadTitle(record, 'running'),
          input: record.staged.input,
          onTurnBound: async ({ threadId, turnId }) => {
            const outcome = await scheduler.bindTurnIdentity({
              admissionIdentity: grant.identity,
              reservationToken: grant.reservationToken,
              turnIdentity: { threadId, turnId }
            });
            boundIdentity = outcome.reservation.identity;
            record.schedulerIdentity = boundIdentity;
            await advanceJournalTo(record, ['invocation_registered', 'turn_started'], {
              threadId,
              turnId
            });
          },
          onImageStarted: async ({ threadId, turnId, itemId }) => {
            const outcome = await scheduler.bindImageIdentity({
              turnBoundIdentity: boundIdentity,
              reservationToken: grant.reservationToken,
              itemIdentity: { itemId }
            });
            boundIdentity = outcome.reservation.identity;
            record.schedulerIdentity = boundIdentity;
            await advanceJournalTo(record, ['image_started'], { threadId, turnId, itemId });
          }
        });
        receiptSnapshot = attempt.receipt
          ?? await record.authorities.receipt.readSnapshot();
        if (receiptSnapshot.state !== 'image_recorded'
          || receiptSnapshot.savedPath !== attempt.evidence.savedPath
          || !SHA256.test(receiptSnapshot.pngSha256)) {
          throw new ImagegenProductionCoordinatorError(
            'IMAGEGEN_OFFICIAL_RECEIPT_INCOMPLETE',
            '官方 App Server item 与 PNG receipt 尚未形成可结算证据'
          );
        }
        await advanceJournalTo(record, ['image_recorded'], {
          threadId: attempt.threadId,
          turnId: attempt.turnId,
          itemId: attempt.itemId,
          pngSha256: receiptSnapshot.pngSha256,
          savedPath: receiptSnapshot.savedPath
        });
        let publicationSettlement = null;
        let publicationPermit = null;
        const settled = await record.port.settleCompleted({
          execution: record.execution,
          slot: record.fence.slot,
          claimFence: record.fence,
          generatedPath: receiptSnapshot.savedPath,
          pngSha256: receiptSnapshot.pngSha256,
          generatedImageRoot: record.generatedImagesRoot,
          sessionRoots: record.sessionRoots,
          withProjectIntegrityClear: (operation) => (
            withProjectIntegrityClear(record, currentAccount, operation, {
              scheduler,
              reservationToken: grant.reservationToken,
              boundIdentity,
              receipt: receiptSnapshot,
              expectedPngSha256: receiptSnapshot.pngSha256,
              completePublication: async (publication) => {
                await advancePublicationJournal({
                  record,
                  attempt,
                  receipt: receiptSnapshot,
                  publication
                });
              },
              onSettlement: (value) => { publicationSettlement = value; },
              onPermit: (value) => { publicationPermit = value; }
            })
          ),
          verifyFenceInTransaction: async (publicationAuthority) => {
            const current = normalizeAccountContext(publicationAuthority);
            if (current.accountIdentityHash !== record.accountIdentityHash
              || current.runtimeGeneration !== record.fence.runtimeGeneration
              || publicationPermit === null
              || publicationAuthority.publicationPermit !== publicationPermit
              || publicationPermit.pngSha256 !== receiptSnapshot.pngSha256) {
              const error = new ImagegenProductionCoordinatorError(
                'IMAGEGEN_RUNTIME_CHANGED_BEFORE_PUBLICATION',
                'App Server account/runtime 在正式落库前发生变化，结果已保留等待安全恢复'
              );
              error.protectedRecovery = true;
              throw error;
            }
            const [currentClaim, currentReceipt] = await Promise.all([
              record.authorities.journal.inspect(record.fence),
              record.authorities.receipt.readSnapshot()
            ]);
            if (currentClaim?.state?.stableState !== 'image_recorded'
              || currentClaim.state.overlay !== null
              || !isDeepStrictEqual(currentReceipt, receiptSnapshot)) {
              const error = new ImagegenProductionCoordinatorError(
                'IMAGEGEN_CLAIM_AUTHORITY_CHANGED_BEFORE_PUBLICATION',
                'claim journal 或 invocation receipt 在正式落库前发生变化'
              );
              error.protectedRecovery = true;
              throw error;
            }
            return true;
          }
        });
        if (settled?.pngSha256 !== receiptSnapshot.pngSha256) {
          const error = new ImagegenProductionCoordinatorError(
            'FORMAL_OUTPUT_HASH_CONFLICT',
            'pooled worker 正式落库 PNG 未与官方 receipt SHA-256 形成同一证明'
          );
          error.reasonCode = 'FORMAL_OUTPUT_HASH_CONFLICT';
          error.protectedRecovery = true;
          throw error;
        }
        if (publicationSettlement === null) {
          throw new ImagegenProductionCoordinatorError(
            'IMAGEGEN_SCHEDULER_PUBLICATION_AUTHORITY_REQUIRED',
            '正式落库完成但 durable scheduler publication permit 未结算'
          );
        }
        if (publicationPermit === null
          || typeof scheduler.acknowledgePublicationPermit !== 'function') {
          throw new ImagegenProductionCoordinatorError(
            'IMAGEGEN_SCHEDULER_PUBLICATION_AUTHORITY_REQUIRED',
            '正式落库完成但缺少 durable terminal publication acknowledgement'
          );
        }
        const slotDrainedBeforeSettlement = isClosed();
        if (slotDrainedBeforeSettlement) {
          await finishExecutionSlot({
            port: record.port,
            execution: record.execution,
            executionKey: record.executionKey,
            slot: record.fence.slot,
            result: Object.freeze({ done: true, completed: true })
          });
        }
        routeGrants(publicationSettlement.grants, scheduler, currentAccount);
        const finalized = await attempt.finalize({
          terminalName: threadTitle(record, 'completed'),
          businessCommitted: true,
          capacityReleased: true
        }).catch((error) => Object.freeze({
          cleanupComplete: false,
          cleanupErrors: Object.freeze([safeError(error)])
        }));
        reportPinWarnings([
          attempt.pinWarning,
          ...(Array.isArray(finalized?.pinWarnings) ? finalized.pinWarnings : [])
        ]);
        await continueOrDrainTerminalSlot({
          record,
          client,
          pinAdapter,
          accountContext: currentAccount,
          scheduler,
          result: Object.freeze({ done: true, completed: true }),
          slotAlreadyDrained: slotDrainedBeforeSettlement
        });
        await scheduler.acknowledgePublicationPermit({
          reservationToken: grant.reservationToken,
          identity: boundIdentity,
          outcome: 'provider_success',
          permitId: publicationPermit.permitId,
          pngSha256: publicationPermit.pngSha256,
          receiptSha256: publicationPermit.receiptSha256,
          quarantineAuthoritySha256: null
        });
        removeClaim(claimKey(grant.identity));
        if (!isClosed()) {
          const next = await scheduler.dispatch({
            runtimeGeneration: currentAccount.runtimeGeneration
          });
          routeGrants(next.grants, scheduler, currentAccount);
        }
        if (finalized?.cleanupComplete !== true) {
          setLastError(Object.freeze({
            code: 'IMAGEGEN_MANAGED_THREAD_CLEANUP_FAILED',
            message: '业务已提交且容量已释放，但托管线程未完成安全归档',
            protectedRecovery: true,
            cleanupErrors: finalized?.cleanupErrors ?? []
          }));
        }
      } catch (error) {
        await blockProjectIntegrity({
          record,
          error,
          receipt: receiptSnapshot,
          boundIdentity
        });
        if (receiptSnapshot?.state === 'image_recorded' && !isClosed()) {
          // The provider turn is terminal and its exact PNG receipt is durable,
          // so this process must stop presenting the project execution lease as
          // live work.  Keep the scheduler reservation and claim authority, but
          // turn the record into a recovery-owned context and relinquish the
          // local execution slot.  The filesystem handoff inspector can then
          // report ACTIVE_STATE_UNOWNED and the existing persistence RecoveryPort
          // replays publication without launching ImageGen a second time.
          record.rehydrated = true;
          try {
            await finishExecutionSlot({
              port: record.port,
              execution: record.execution,
              executionKey: record.executionKey,
              slot: record.fence.slot,
              result: Object.freeze({
                done: true,
                protectedRecovery: true,
                terminalEvidence: 'image_recorded'
              })
            });
          } catch (releaseError) {
            error.executionReleaseError = safeError(releaseError);
          }
        }
        if (await settleTrustedProviderFailure({
          error,
          record,
          grant,
          scheduler,
          boundIdentity,
          accountContext: currentAccount,
          client,
          pinAdapter
        })) return;
        if (error?.protectedRecovery !== true
          && boundIdentity.threadId === null
          && (error?.deterministicPreDispatch === true
            || error?.deterministicPreAdmission === true
            || error?.outcomeUnknown === false)) {
          await settleDeterministicPreTurnFailure({
            record,
            grant,
            scheduler,
            error,
            accountContext: currentAccount
          });
          return;
        }
        error.protectedRecovery = true;
        error.reservationToken = grant.reservationToken;
        error.claimIdentity = record.authorities.identity;
        error.boundIdentity = boundIdentity;
        throw error;
      }
    });
  }

  const snapshot = () => Object.freeze({
    activeGrants: grantFlights.size,
    activeInterrupts: interruptFlights.size,
    orphanedGrant
  });

  const interruptProject = async ({ projectId, executionId = null, reasonCode } = {}) => {
    const records = listClaims().filter((record) => record.fence.projectId === projectId
      && (executionId === null || record.fence.executionId === executionId));
    const outcomes = [];
    for (const record of records) {
      const key = claimKey(record.identity);
      let operation = interruptFlights.get(key);
      if (!operation) {
        operation = (async () => {
          const receipt = await record.authorities?.receipt?.readSnapshot?.();
          if (!receipt || receipt.threadId === null || receipt.turnId === null) {
            return Object.freeze({ claimId: record.fence.claimId, outcome: 'not_turn_bound' });
          }
          const interruptor = createInterruptor({
            manager,
            invocationReceiptStore: record.authorities.receipt,
            projectRootIdentity: record.execution.projectRootIdentity
          });
          const result = await interruptor.interrupt({
            identity: record.fence,
            threadId: receipt.threadId,
            turnId: receipt.turnId,
            dispatchId: createInterruptDispatchId(),
            reasonCode
          });
          return Object.freeze({
            claimId: record.fence.claimId,
            outcome: result.outcome
          });
        })().finally(() => {
          if (interruptFlights.get(key) === operation) interruptFlights.delete(key);
        });
        interruptFlights.set(key, operation);
      }
      try {
        outcomes.push(await operation);
      } catch (error) {
        outcomes.push(Object.freeze({
          claimId: record.fence.claimId,
          outcome: 'uncertain',
          error: safeError(error)
        }));
      }
    }
    return Object.freeze(outcomes);
  };

  return Object.freeze({
    hasActivity: () => grantFlights.size > 0 || interruptFlights.size > 0,
    interruptProject,
    routeGrants,
    snapshot
  });
};
