import { ImagegenProductionCoordinatorError, SHA256 } from './imagegen-production-coordinator-contracts.mjs';
import { isAbsolute } from 'node:path';

export const advanceJournalTo = async (record, states, summary) => {
  for (const state of states) {
    await record.authorities.journal.advanceStable(record.fence, state, {
      ...summary,
      state
    });
  }
};

export const advancePublicationJournal = async ({ record, attempt, receipt, publication }) => {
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
