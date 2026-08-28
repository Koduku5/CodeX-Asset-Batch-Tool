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
  removeClaim,
  finishExecutionSlot,
  claimNext
}) => {
  const grantFlights = new Map();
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
      if (grantFlights.has(grant.reservationToken)) continue;
      const flight = launchGrant({ record, grant, scheduler, accountContext })
        .catch((error) => {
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
    if (!isClosed()) {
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
      } catch (claimError) {
        claimError.protectedRecovery = true;
        setLastError(safeError(claimError));
      }
    }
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
      let attempt = null;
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
            await advanceJournalTo(record, ['image_started'], { threadId, turnId, itemId });
          }
        });
        const receiptSnapshot = attempt.receipt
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
        const settled = await record.port.settleCompleted({
          execution: record.execution,
          slot: record.fence.slot,
          claimFence: record.fence,
          generatedPath: receiptSnapshot.savedPath,
          pngSha256: receiptSnapshot.pngSha256,
          generatedImageRoot: record.generatedImagesRoot,
          sessionRoots: record.sessionRoots
        });
        await advanceJournalTo(record, [
          'staged',
          'evidence_verified',
          'publishing',
          'completed'
        ], {
          settlement: settled ?? null,
          pngSha256: receiptSnapshot.pngSha256,
          officialIdentity: {
            threadId: attempt.threadId,
            turnId: attempt.turnId,
            itemId: attempt.itemId
          }
        });
        const released = await exactSettlement({
          scheduler,
          grant,
          boundIdentity,
          outcome: 'provider_success'
        });
        routeGrants(released.grants, scheduler, currentAccount);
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
        removeClaim(claimKey(grant.identity));
        if (!isClosed()) {
          try {
            await claimNext({
              port: record.port,
              execution: record.execution,
              executionKey: record.executionKey,
              slot: record.fence.slot,
              client,
              pinAdapter,
              accountContext: currentAccount,
              scheduler
            });
          } catch (error) {
            error.protectedRecovery = true;
            setLastError(safeError(error));
          }
        }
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
    orphanedGrant
  });

  return Object.freeze({
    hasActivity: () => grantFlights.size > 0,
    routeGrants,
    snapshot
  });
};
