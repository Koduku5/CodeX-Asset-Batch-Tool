import { join } from 'node:path';

import { normalizeClaimFenceV1 } from '../../engine/scripts/lib/imagegen-claim-contract.mjs';
import { normalizeRecoveryFenceV1 } from './imagegen-recovery/contracts.mjs';
import {
  ImagegenProductionCoordinatorError,
  canonicalDirectory,
  claimKey,
  normalizeAccountContext,
  normalizeClaimResult,
  normalizeExecution,
  safeError
} from './imagegen-production-coordinator-contracts.mjs';
import {
  quarantinedResultSha256
} from './builtin-generation/quarantined-result-contract.mjs';
import {
  directedRetryRuntimeSuccessorFence
} from './imagegen-directed-retry-runtime-successor.mjs';

/** Owns activation of a single persistent replacement for a discarded generation claim. */
export const createImagegenDirectedRetryController = ({
  claims,
  retainedRecoveryClaims,
  exactQuarantinedResultForRecord,
  canonicalJson,
  projectIntegrityGate,
  manager,
  schedulerFor,
  executionController,
  readNow,
  stageInputs,
  resolveGeneratedImagesRoot,
  initializeAuthorities
}) => async ({
  fullFence: rawFence,
  assetKey,
  retiredClaim,
  replacementClaim,
  quarantinedResult: rawQuarantinedResult
} = {}) => {
  const fullFence = normalizeRecoveryFenceV1(rawFence);
  if (fullFence.lane !== 'generation') {
    throw new ImagegenProductionCoordinatorError(
      'IMAGEGEN_DIRECTED_RETRY_LANE_UNSUPPORTED',
      '当前定向重试 authority 只接受普通 generation claim'
    );
  }
  const oldKey = claimKey(fullFence);
  const oldRecord = claims.get(oldKey) ?? retainedRecoveryClaims.get(oldKey) ?? null;
  if (oldRecord === null || oldRecord.authorities === null
    || oldRecord.schedulerIdentity === null
    || oldRecord.accountIdentityHash !== fullFence.accountIdentityHash
    || oldRecord.execution.projectRootIdentity !== fullFence.projectRootIdentity
    || typeof oldRecord.port.activateDirectedRetry !== 'function') {
    throw new ImagegenProductionCoordinatorError(
      'IMAGEGEN_DIRECTED_RETRY_AUTHORITY_MISSING',
      '定向重试缺少原 claim、journal 或 generation lane authority'
    );
  }
  const quarantinedResult = exactQuarantinedResultForRecord(
    oldRecord,
    rawQuarantinedResult
  );
  let effectiveRetiredClaim = retiredClaim;
  let effectiveReplacementClaim = replacementClaim;
  let replacementFence = normalizeClaimFenceV1(effectiveReplacementClaim?.fence);
  const assertReplacementBinding = (boundRetiredClaim, boundReplacementClaim, boundFence) => {
    const sameOldFence = Object.keys(oldRecord.fence).every(
      (field) => boundRetiredClaim?.fence?.[field] === oldRecord.fence[field]
    );
    const replacementOf = boundReplacementClaim?.replacementOf;
    const sameReplacementOf = replacementOf?.fence
      && Object.keys(oldRecord.fence).every(
        (field) => replacementOf.fence[field] === oldRecord.fence[field]
      );
    if (!sameOldFence || !sameReplacementOf
      || boundRetiredClaim?.state?.overlay !== 'retired'
      || boundReplacementClaim?.state?.stableState !== 'claimed'
      || boundReplacementClaim?.state?.overlay !== null
      || boundReplacementClaim.queueItemKey !== assetKey
      || assetKey !== oldRecord.claim.queueItemKey
      || boundReplacementClaim.promptSha256 !== boundRetiredClaim.promptSha256
      || canonicalJson(boundReplacementClaim.sourceImageFingerprint)
        !== canonicalJson(boundRetiredClaim.sourceImageFingerprint)
      || canonicalJson(boundReplacementClaim.referenceFingerprints)
        !== canonicalJson(boundRetiredClaim.referenceFingerprints)
      || boundFence.fenceEpoch <= fullFence.fenceEpoch) {
      throw new ImagegenProductionCoordinatorError(
        'IMAGEGEN_DIRECTED_RETRY_FENCE_CONFLICT',
        'replacement claim 未绑定被明确放弃的完整旧 fence 与不可变输入'
      );
    }
  };
  assertReplacementBinding(effectiveRetiredClaim, effectiveReplacementClaim, replacementFence);
  if (projectIntegrityGate === null) {
    throw new ImagegenProductionCoordinatorError(
      'PROJECT_INTEGRITY_GATE_REQUIRED',
      '定向重试必须在服务端 project integrity gate 下激活'
    );
  }
  return manager.withAccountScopedClientAdmission(async (client, rawAccountContext) => {
    const accountContext = normalizeAccountContext(rawAccountContext);
    if (accountContext.accountIdentityHash !== fullFence.accountIdentityHash) {
      throw new ImagegenProductionCoordinatorError(
        'IMAGEGEN_DIRECTED_RETRY_ACCOUNT_MISMATCH',
        '定向重试与当前 Codex 账号不一致'
      );
    }
    const scheduler = await schedulerFor(accountContext, client);
    const migrationSourceFence = replacementFence;
    const migrationRequired = replacementFence.runtimeGeneration
      !== accountContext.runtimeGeneration;
    if (migrationRequired) {
      if (typeof oldRecord.authorities.journal
        .migrateDirectedRetryRuntimeGeneration !== 'function') {
        throw new ImagegenProductionCoordinatorError(
          'IMAGEGEN_DIRECTED_RETRY_RUNTIME_MIGRATION_REQUIRED',
          '持久定向重试需要显式迁移到当前 runtimeGeneration'
        );
      }
      replacementFence = directedRetryRuntimeSuccessorFence(
        replacementFence,
        accountContext.runtimeGeneration
      );
    }
    const replacementIdentity = Object.freeze({
      ...replacementFence,
      projectRootIdentity: fullFence.projectRootIdentity,
      threadId: null,
      turnId: null,
      itemId: null
    });
    const replacementKey = claimKey(replacementIdentity);
    if (replacementFence.runtimeGeneration !== accountContext.runtimeGeneration) {
      throw new ImagegenProductionCoordinatorError(
        'IMAGEGEN_DIRECTED_RETRY_FENCE_CONFLICT',
        'runtime successor 未绑定当前 runtimeGeneration'
      );
    }
    let existing = claims.get(replacementKey) ?? null;
    if (migrationRequired && existing === null) {
      const staleIdentity = Object.freeze({
        ...migrationSourceFence,
        projectRootIdentity: fullFence.projectRootIdentity,
        threadId: null,
        turnId: null,
        itemId: null
      });
      const staleKey = claimKey(staleIdentity);
      const stale = claims.get(staleKey) ?? null;
      if (stale !== null && stale.claim === null && stale.authorities === null
        && stale.schedulerIdentity === null && stale.reservationToken === null) {
        claims.delete(staleKey);
        Object.assign(stale, {
          fence: replacementFence,
          identity: replacementIdentity,
          preparationState: 'directed_retry_preparing',
          preparationError: null
        });
        claims.set(replacementKey, stale);
        existing = stale;
      }
    }
    if (existing?.authorities !== null && existing?.authorities !== undefined) {
      return Object.freeze({
        status: 'already_activated',
        fullFence: Object.freeze({
          accountIdentityHash: existing.accountIdentityHash,
          ...existing.authorities.identity
        })
      });
    }
    const execution = existing?.execution ?? normalizeExecution(
      await oldRecord.port.rehydrateExecution({ identities: [replacementIdentity] }),
      'generation'
    );
    const executionKey = existing?.executionKey
      ?? `directed-retry\0generation\0${replacementFence.projectId}\0${replacementFence.claimId}`;
    const record = existing ?? {
      port: oldRecord.port,
      execution,
      executionKey,
      accountIdentityHash: accountContext.accountIdentityHash,
      claim: null,
      fence: replacementFence,
      identity: replacementIdentity,
      schedulerIdentity: null,
      reservationToken: null,
      preparationState: 'directed_retry_preparing',
      staged: null,
      authorities: null,
      generatedImagesRoot: null,
      sessionRoots: null,
      preparationError: null,
      directedRetryOf: fullFence,
      quarantinedResult: null,
      releasedPublication: null
    };
    if (existing === null) {
      claims.set(replacementKey, record);
      executionController.register({
        executionKey,
        port: oldRecord.port,
        execution,
        nowMs: readNow().getTime()
      });
      executionController.reconcileFailedClaiming({
        executionKey,
        ownedSlots: new Set([replacementFence.slot]),
        hasOwnedClaims: true
      });
    }
    try {
      await projectIntegrityGate.withProjectIntegrityClear({
        projectId: replacementFence.projectId
      }, async () => {
        await scheduler.enqueue(replacementIdentity);
        record.preparationState = 'scheduler_queued_lane_pending';
        if (migrationRequired) {
          const migrated = await oldRecord.authorities.journal
            .migrateDirectedRetryRuntimeGeneration(
              migrationSourceFence,
              replacementFence
            );
          effectiveRetiredClaim = migrated.retiredClaim;
          effectiveReplacementClaim = migrated.replacementClaim;
          assertReplacementBinding(
            effectiveRetiredClaim,
            effectiveReplacementClaim,
            replacementFence
          );
        }
        record.claim = normalizeClaimResult(await oldRecord.port.activateDirectedRetry({
          execution,
          queueItemKey: assetKey,
          previousClaimFence: oldRecord.fence,
          claimFence: replacementFence
        }), replacementFence);
        record.preparationState = 'local_claimed';
      });
      const staged = await stageInputs({ execution, claim: record.claim, fence: replacementFence });
      const generatedImagesRoot = canonicalDirectory(
        await resolveGeneratedImagesRoot({ client, accountContext, execution, claim: record.claim }),
        'generatedImagesRoot'
      );
      if (typeof accountContext.codexHome !== 'string') {
        throw new ImagegenProductionCoordinatorError(
          'CODEX_HOME_UNAVAILABLE',
          '不能为定向重试建立 Codex session 根'
        );
      }
      const authorities = await initializeAuthorities({
        execution,
        claim: record.claim,
        fence: replacementFence,
        staged,
        generatedImagesRoot
      });
      Object.assign(record, {
        staged,
        authorities,
        generatedImagesRoot,
        sessionRoots: Object.freeze([
          join(accountContext.codexHome, 'sessions'),
          join(accountContext.codexHome, 'archived_sessions')
        ]),
        preparationState: 'scheduler_queued'
      });
      return Object.freeze({
        status: 'activated',
        fullFence: Object.freeze({
          accountIdentityHash: accountContext.accountIdentityHash,
          ...authorities.identity
        }),
        quarantinedResultSha256: quarantinedResultSha256(quarantinedResult)
      });
    } catch (error) {
      record.preparationState = 'protected_recovery';
      record.preparationError = safeError(error);
      error.protectedRecovery = true;
      throw error;
    }
  });
};
