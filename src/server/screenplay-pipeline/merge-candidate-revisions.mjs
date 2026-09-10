import { fail } from './contracts.mjs';
import { jsonSha256 } from './episode-candidate-schema.mjs';
import { readOriginalEpisodeCandidateResult } from './episode-candidate-store.mjs';
import { readEpisodeCandidateRevision } from './episode-candidate-revisions.mjs';
import { mergeBindingFingerprint, sameJson } from './first-merge-contracts.mjs';
import { isRecordedRepairContinuation } from './candidate-repair-binding.mjs';

const invalid = () => fail('MERGE_CANDIDATE_REVISION_INVALID', '候选变更缺少当前消解授权的不可变修订链');
const authorized = (record, binding) => record.request.mergeBinding?.operationId === binding.operationId
  && record.request.mergeBinding.inputFingerprint === binding.inputFingerprint
  && sameJson(record.request.mergeBinding.runFence, binding.runFence);

async function previousReceipt({ projectRoot, document, episodeIndex, expectedHash, binding, invocation = null }) {
  let record = await readEpisodeCandidateRevision(projectRoot, episodeIndex, document);
  let result = record?.result ?? await readOriginalEpisodeCandidateResult(projectRoot, episodeIndex, document);
  const revisions = [], seen = new Set();
  while (jsonSha256(result) !== expectedHash) {
    if (!record || seen.has(record.revisionId)) invalid();
    if (!authorized(record, binding)) {
      const previous = record.request.mergeBinding;
      if (!invocation || !previous || mergeBindingFingerprint({ ...invocation, runFence: previous.runFence }) !== previous.inputFingerprint
        || !await isRecordedRepairContinuation({ projectRoot, document, previous, requireCurrent: false,
          next: { ...binding, candidateReceiptHashes: invocation.candidateReceiptHashes } })) invalid();
    }
    seen.add(record.revisionId); revisions.push(record.revisionId);
    const expectedPrevious = record.request.previousResultHash;
    record = record.previousRevisionId === null ? null
      : await readEpisodeCandidateRevision(projectRoot, episodeIndex, document, record.previousRevisionId);
    result = record?.result ?? await readOriginalEpisodeCandidateResult(projectRoot, episodeIndex, document);
    if (!result || jsonSha256(result) !== expectedPrevious) invalid();
  }
  return { result, revisions };
}

// An interrupted outer turn still owns the pre-repair input. Reconstruct that
// exact input from the authorized revision chain, never from arbitrary hashes.
export async function recoverMergeCandidateRevisionBasis({ projectRoot, document, currentResults, snapshot }) {
  let receiptHashes = null;
  for (const result of currentResults) {
    const revision = await readEpisodeCandidateRevision(projectRoot, result.episodeIndex, document);
    if (revision && authorized(revision, snapshot)) {
      const hashes = revision.request.mergeBinding.candidateReceiptHashes;
      if (!Array.isArray(hashes) || receiptHashes && !sameJson(receiptHashes, hashes)) invalid();
      receiptHashes = hashes;
    }
  }
  if (receiptHashes === null) return null;
  const byEpisode = new Map(receiptHashes.map(receipt => [receipt.episodeIndex, receipt.receiptHash]));
  if (byEpisode.size !== receiptHashes.length || receiptHashes.some(receipt => !currentResults.some(result => result.episodeIndex === receipt.episodeIndex))) invalid();
  return Promise.all(currentResults.map(async current => {
    const expectedHash = byEpisode.get(current.episodeIndex);
    if (expectedHash === undefined) return current;
    if (!/^[a-f0-9]{64}$/u.test(expectedHash ?? '')) invalid();
    return (await previousReceipt({ projectRoot, document, episodeIndex: current.episodeIndex, expectedHash, binding: snapshot })).result;
  }));
}

export async function authorizeMergeCandidateRevision({ projectRoot, document, previousInvocation, nextInvocation, binding, receiptHashes }) {
  if (!sameJson(receiptHashes, nextInvocation.candidateReceiptHashes)
    || sameJson(previousInvocation.candidateReceiptHashes, nextInvocation.candidateReceiptHashes)
    || previousInvocation.inputFingerprint !== binding.inputFingerprint
    || mergeBindingFingerprint(previousInvocation) !== previousInvocation.inputFingerprint
    || mergeBindingFingerprint({ ...previousInvocation, candidateReceiptHashes: receiptHashes }) !== nextInvocation.inputFingerprint) invalid();
  const revisions = [];
  for (const old of previousInvocation.candidateReceiptHashes) {
    const next = nextInvocation.candidateReceiptHashes.find(item => item.episodeIndex === old.episodeIndex);
    if (!next) invalid();
    if (next.receiptHash === old.receiptHash) continue;
    const lineage = await previousReceipt({ projectRoot, document, episodeIndex: old.episodeIndex, expectedHash: old.receiptHash, binding, invocation: previousInvocation });
    if (!lineage.revisions.length) invalid();
    revisions.push({ episodeIndex: old.episodeIndex, revisionIds: lineage.revisions });
  }
  return { operationId: binding.operationId, runFence: binding.runFence,
    previousInputFingerprint: previousInvocation.inputFingerprint, nextInputFingerprint: nextInvocation.inputFingerprint,
    previousCandidateReceiptHashes: previousInvocation.candidateReceiptHashes,
    nextCandidateReceiptHashes: nextInvocation.candidateReceiptHashes, revisions };
}

export async function verifyMergeCandidateRevisionProofs({ projectRoot, document, invocation, execution }) {
  const proofs = execution.candidateRebindings ?? [];
  for (const [index, proof] of proofs.entries()) {
    if (index && proofs[index - 1].nextInputFingerprint !== proof.previousInputFingerprint) invalid();
    const previousInvocation = { ...invocation, runFence: proof.runFence,
      candidateReceiptHashes: proof.previousCandidateReceiptHashes, inputFingerprint: proof.previousInputFingerprint };
    const nextInvocation = { ...invocation, runFence: proof.runFence,
      candidateReceiptHashes: proof.nextCandidateReceiptHashes, inputFingerprint: proof.nextInputFingerprint };
    const verified = await authorizeMergeCandidateRevision({ projectRoot, document, previousInvocation, nextInvocation,
      binding: { operationId: proof.operationId, inputFingerprint: proof.previousInputFingerprint, runFence: proof.runFence },
      receiptHashes: proof.nextCandidateReceiptHashes });
    if (!sameJson(verified, proof)) invalid();
  }
}
