import { dirname, join } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { readBoundedImmutableJson } from './immutable-json-store-support.mjs';
import { assertSafeTargetChain } from '../software-workspace/path-safety.mjs';
import { writeJsonFileAtomic } from '../storage/atomic-json-file.mjs';
import { publishJsonExclusive } from '../../../engine/scripts/lib/pipeline-runtime/lock-protocol.mjs';
import { fail, screenplayPipelinePaths } from './contracts.mjs';
import { jsonSha256, CURRENT_EPISODE_SCHEMA_VERSION } from './episode-candidate-schema.mjs';
import { readOriginalEpisodeCandidateResult, validateEpisodeCandidateResult } from './episode-candidate-store.mjs';
import { validateEpisodeExtractionState } from './episode-extraction-state.mjs';
import { buildEpisodeRepairSourceBindings, validateEpisodeRepairSourceDispositions } from './episode-repair-sources.mjs';

const SHA = /^[a-f0-9]{64}$/u;
export const candidateRevisionRoot = projectRoot => join(screenplayPipelinePaths(projectRoot).coreferenceCandidates, '.revisions');
export const candidateRevisionEpisodeRoot = (projectRoot, episodeIndex) => {
  if (!Number.isSafeInteger(episodeIndex) || episodeIndex < 1) fail('INVALID_EPISODE_INDEX', '候选修订剧集无效');
  return join(candidateRevisionRoot(projectRoot), String(episodeIndex));
};
export async function readCandidateRevisionJson(projectRoot, target) {
  await assertSafeTargetChain(projectRoot, target, '候选修订');
  try { return await readBoundedImmutableJson(target, { errorCode: 'EPISODE_CANDIDATE_REVISION_INVALID', label: '候选修订' }); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
export async function writeCandidateRevisionJson(projectRoot, target, value, { immutable = false } = {}) {
  await assertSafeTargetChain(projectRoot, target, '候选修订');
  await mkdir(dirname(target), { recursive: true });
  await assertSafeTargetChain(projectRoot, target, '候选修订');
  if (!immutable) return writeJsonFileAtomic(target, value);
  try { await publishJsonExclusive(target, value); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (jsonSha256(await readCandidateRevisionJson(projectRoot, target)) !== jsonSha256(value)) {
      fail('EPISODE_CANDIDATE_REVISION_CONFLICT', '不可变候选修订不能被覆盖');
    }
  }
}

export async function readEpisodeCandidateRevision(projectRoot, episodeIndex, document, revisionId = null, seen = new Set()) {
  const root = candidateRevisionEpisodeRoot(projectRoot, episodeIndex);
  let expectedRecordHash = null;
  if (revisionId === null) {
    const pointer = await readCandidateRevisionJson(projectRoot, join(root, 'CURRENT.json'));
    if (pointer === null) return null;
    if (pointer.sourceFingerprint !== document.sourceFingerprint || !SHA.test(pointer.revisionId ?? '') || !SHA.test(pointer.recordHash ?? '')) {
      fail('EPISODE_CANDIDATE_REVISION_INVALID', '当前候选修订指针与冻结来源不一致');
    }
    revisionId = pointer.revisionId;
    expectedRecordHash = pointer.recordHash;
  }
  if (!SHA.test(revisionId) || seen.has(revisionId)) fail('EPISODE_CANDIDATE_REVISION_INVALID', '候选修订编号或前序链无效');
  seen.add(revisionId);
  const record = await readCandidateRevisionJson(projectRoot, join(root, `${revisionId}.json`));
  if (!record || record.revisionId !== revisionId || record.sourceFingerprint !== document.sourceFingerprint
    || record.episodeIndex !== episodeIndex || record.protocolVersion !== 1
    || record.resultSha256 !== jsonSha256(record.result)
    || !record.lineageByCandidateId || !record.replacements || !record.state || !record.request
    || record.state.schemaVersion !== CURRENT_EPISODE_SCHEMA_VERSION
    || expectedRecordHash !== null && jsonSha256(record) !== expectedRecordHash) {
    fail('EPISODE_CANDIDATE_REVISION_INVALID', '候选修订缺少完整原答卷、来源或血缘');
  }
  const { repairId, ...requestBody } = record.request;
  const storedRequest = await readCandidateRevisionJson(projectRoot,
    join(root, 'requests', `${jsonSha256(record.request.operationId)}.json`));
  if (repairId !== revisionId || jsonSha256(requestBody) !== revisionId || jsonSha256(storedRequest) !== jsonSha256(record.request)
    || record.previousRevisionId !== record.request.previousRevisionId) {
    fail('EPISODE_CANDIDATE_REVISION_INVALID', '候选修订与原不可变请求不一致');
  }
  const prior = record.previousRevisionId === null ? null
    : await readEpisodeCandidateRevision(projectRoot, episodeIndex, document, record.previousRevisionId, seen);
  const previous = prior?.result ?? await readOriginalEpisodeCandidateResult(projectRoot, episodeIndex, document);
  if (!previous || record.request.previousResultHash !== jsonSha256(previous)) {
    fail('EPISODE_CANDIDATE_REVISION_INVALID', '候选修订原始来源回执已经改变');
  }
  validateEpisodeExtractionState(record.state, document, episodeIndex);
  const revalidated = record.state.categories.filter(category => category.retainedReceipt !== true && category.receiptRevalidation);
  if (revalidated.length) {
    const proof = record.receiptRevalidation;
    if (proof?.protocolVersion !== 1 || proof.kind !== 'exact_native_receipt_revalidation' || proof.modelCalls !== 0
      || proof.repairId !== record.revisionId || proof.requestSha256 !== jsonSha256(record.request)
      || proof.sourceFingerprint !== document.sourceFingerprint
      || jsonSha256(proof.ruleFingerprints) !== jsonSha256(record.state.session.ruleFingerprints)
      || proof.parent?.threadId !== record.state.session.parentThreadId
      || proof.parent?.turnId !== record.state.session.turns.at(-1)?.turnId || !SHA.test(proof.parent?.rawOutputSha256 ?? '')
      || jsonSha256(proof.children) !== jsonSha256(revalidated.map(category => category.receiptRevalidation))) {
      fail('EPISODE_CANDIDATE_REVISION_INVALID', '候选修订原回执重验证证明与失败账或会话不一致');
    }
  }
  if (record.state.status !== 'succeeded' || record.state.repairId !== revisionId
    || record.state.semanticReworkRounds <= (prior?.state.semanticReworkRounds ?? 0)) {
    fail('EPISODE_CANDIDATE_REVISION_INVALID', '候选修订必须保留已完成原会话及语义返工账');
  }
  const executed = record.state.categories.filter(category => category.retainedReceipt !== true).map(category => category.category);
  if (jsonSha256(executed) !== jsonSha256(record.executedCategories)) fail('EPISODE_CANDIDATE_REVISION_INVALID', '候选修订执行分工与回执不符');
  const bindings = buildEpisodeRepairSourceBindings(previous, record.previousRevisionId);
  for (const category of executed) validateEpisodeRepairSourceDispositions({
    output: record.state.categories.find(entry => entry.category === category).response.output,
    bindings: bindings[category], episode: document.episodes.find(episode => episode.episodeIndex === episodeIndex), document
  });
  const stripRevision = candidate => { const { revisionId: _, ...value } = candidate; return value; };
  if (jsonSha256(record.state.categories.flatMap(category => category.candidates).map(stripRevision))
    !== jsonSha256(record.result.candidates.map(stripRevision))) {
    fail('EPISODE_CANDIDATE_REVISION_INVALID', '候选快照必须来自已验收分工回执');
  }
  validateEpisodeCandidateResult(record.result, document, episodeIndex);
  const ids = record.result.candidates.map(candidate => candidate.candidateId);
  if (ids.some(id => !Array.isArray(record.lineageByCandidateId[id]) || !record.lineageByCandidateId[id].length
    || record.lineageByCandidateId[id].some(origin => typeof origin !== 'string' || !origin))) {
    fail('EPISODE_CANDIDATE_REVISION_INVALID', '候选修订不能丢弃任务族血缘');
  }
  return record;
}

export async function publishEpisodeCandidateRevision(projectRoot, record, document) {
  const root = candidateRevisionEpisodeRoot(projectRoot, record.episodeIndex);
  await writeCandidateRevisionJson(projectRoot, join(root, `${record.revisionId}.json`), record, { immutable: true });
  await readEpisodeCandidateRevision(projectRoot, record.episodeIndex, document, record.revisionId);
  await writeCandidateRevisionJson(projectRoot, join(root, 'CURRENT.json'), {
    revisionId: record.revisionId, sourceFingerprint: document.sourceFingerprint, recordHash: jsonSha256(record)
  });
  return record;
}
