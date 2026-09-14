import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { hasTerminalImagegenRecoveryReceipt } from './imagegen-app-server-thread-read-recovery.mjs';
import { canonicalDirectory, requireScheduler, ImagegenProductionCoordinatorError } from './imagegen-production-coordinator-contracts.mjs';

const IDENTITY_FIELDS = Object.freeze([
  'projectId', 'projectRootIdentity', 'lane', 'executionId', 'slot', 'claimId',
  'nonce', 'fenceEpoch', 'runtimeGeneration', 'threadId', 'turnId', 'itemId'
]);

// This is only a read-only cross-account admission check. It grants no authority
// to settle, retry or publish the old account's claim. Exact successful evidence
// is cached; changed scheduler/receipt identities must be verified again.
export const createForeignImagegenCompletionVerifier = ({
  readReceipt,
  readTerminalThread = null,
  now = Date.now
}) => {
  const verified = new Set();
  return async ({ accountIdentityHash, snapshot, withdrawals, client, accountContext }) => {
    if (withdrawals.length > 0 || snapshot.queues.some(queue => queue.pending.length > 0)) return false;
    const results = await Promise.all(snapshot.reservations.map(async reservation => {
      if (reservation.publicationPermit !== null) return false;
      const { identity } = reservation;
      if (!identity.threadId || !identity.turnId || !identity.itemId) return false;
      try {
        const receipt = await readReceipt(identity, accountContext, client);
        if (!receipt || receipt.state !== 'image_started'
          || receipt.savedPath !== null || receipt.pngSha256 !== null
          || IDENTITY_FIELDS.some(field => receipt[field] !== identity[field])) return false;
        const key = createHash('sha256')
          .update(JSON.stringify([accountIdentityHash, identity, receipt])).digest('hex');
        if (verified.has(key)) return true;
        const terminalClient = !client || readTerminalThread === null ? client : {
            readThread: async (threadId, options) => {
              try {
                return await client.readThread(threadId, options);
              } catch (primaryError) {
                return readTerminalThread({
                  threadId,
                  includeTurns: options?.includeTurns === true,
                  primaryError
                });
              }
            }
          };
        if (!terminalClient || !await hasTerminalImagegenRecoveryReceipt({
          client: terminalClient,
          receipt, nowMs: now(), requireNoImage: true
        })) return false;
        verified.add(key);
        if (verified.size > 256) verified.delete(verified.values().next().value);
        return true;
      } catch {
        // Missing, changed, unsafe or unreadable evidence cannot remove a block.
        return false;
      }
    }));
    return results.every(Boolean);
  };
};

export const createForeignAccountAdmissionGuard = ({ applicationStateRoot, workspace,
  createReceipt, resolveGeneratedImagesRoot, openScheduler, readTerminalThread = null, now }) => {
  const verifyCompletion = createForeignImagegenCompletionVerifier({ now, readTerminalThread,
    readReceipt: async (identity, accountContext, client) => {
      // Resolve existing staging without creating directories or claim markers.
      const staging = workspace.stagingPathFor(identity);
      return createReceipt({
        receiptFile: join(staging.stagingPath, 'invocation-receipt.v1.json'),
        generatedImagesRoot: canonicalDirectory(await resolveGeneratedImagesRoot({
          client, accountContext, execution: null, claim: null
        }), 'generatedImagesRoot')
      }).readSnapshot();
    }
  });
  return async (accountContext, client) => {
    let files;
    try { files = await readdir(join(applicationStateRoot, 'state', 'imagegen-capacity')); }
    catch (error) { if (error?.code !== 'ENOENT') throw error; return; }
    for (const file of files) {
      const match = /^([0-9a-f]{64})\.v1\.json$/u.exec(file);
      if (!match || match[1] === accountContext.accountIdentityHash) continue;
      const scheduler = requireScheduler(await openScheduler({ applicationStateRoot,
        accountIdentityHash: match[1], initialRuntimeGeneration: accountContext.runtimeGeneration }));
      const [snapshot, withdrawals] = await Promise.all([
        scheduler.inspect(), scheduler.listPendingWithdrawals()
      ]);
      if (!snapshot.reservations.length && !withdrawals.length
        && !snapshot.queues.some(queue => queue.pending.length > 0)) continue;
      if (await verifyCompletion({ accountIdentityHash: match[1], snapshot,
        withdrawals, client, accountContext })) continue;
      const error = new ImagegenProductionCoordinatorError(
        'IMAGEGEN_ACCOUNT_SWITCH_RECOVERY_REQUIRED',
        '另一个 Codex 账号仍有持久 ImageGen claim；请切回原账号完成恢复或隔离',
        { currentAccountIdentityHash: accountContext.accountIdentityHash,
          blockedAccountIdentityHash: match[1] }
      );
      error.protectedRecovery = true;
      throw error;
    }
  };
};
