import { readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { screenplayPipelinePaths } from './contracts.mjs';
import { readBoundedImmutableJson } from './immutable-json-store-support.mjs';
import { writeJsonFileAtomic } from '../storage/atomic-json-file.mjs';
import { assertSafeTargetChain } from '../software-workspace/path-safety.mjs';
import { sameJson } from './first-merge-contracts.mjs';
import { resumeReconciledMatching } from './merge-execution-state.mjs';
import { isContextCapacityFailure } from './context-capacity-failure.mjs';

const checkpointRoot = projectRoot => join(dirname(screenplayPipelinePaths(projectRoot).formalAssets), 'narrative', 'checkpoints');
const read = async path => {
  try { return await readBoundedImmutableJson(path, { errorCode: 'NARRATIVE_STATE_INVALID', label: '重要性恢复记录' }); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
};
const namesAt = async root => {
  try { return await readdir(root); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
};

export async function grantNarrativeRetries(projectRoot, operationId) {
  const root = checkpointRoot(projectRoot);
  await assertSafeTargetChain(projectRoot, root, '重要性恢复记录');
  for (const name of (await namesAt(root)).filter(name => /^[a-f0-9]{64}-retry\.json$/u.test(name))) {
    const path = join(root, name); await assertSafeTargetChain(projectRoot, path, '重要性恢复记录');
    const state = await read(path);
    if (!state || state.protocolVersion !== 1 || !Number.isSafeInteger(state.failures) || state.failures < 0
      || !Number.isSafeInteger(state.failureLimit) || state.failureLimit < 6 || state.failures > state.failureLimit
      || !Array.isArray(state.retryRequests) || !Array.isArray(state.chargedRequests)) throw new Error('重要性失败预算无效');
    if (state.failures < state.failureLimit || state.retryRequests.includes(operationId)) continue;
    await writeJsonFileAtomic(path, { ...state, failureLimit: state.failureLimit + 5, retryRequests: [...state.retryRequests, operationId] });
  }
}

export async function recoverNarrativeExecution({ projectRoot, snapshot, sourceFingerprint, reconcileTurn, commit = action => action() }) {
  const base = dirname(screenplayPipelinePaths(projectRoot).formalAssets), root = checkpointRoot(projectRoot);
  await assertSafeTargetChain(projectRoot, root, '重要性恢复记录');
  const progressPath = join(base, 'asset-matching', 'progress.json');
  await assertSafeTargetChain(projectRoot, progressPath, '重要性阶段记录');
  const progress = await read(progressPath);
  if (snapshot.stage !== 'turn_started' || progress?.phase !== 'importance' || progress.sourceFingerprint !== sourceFingerprint
    || !sameJson(progress.runFence, snapshot.runFence)) return false;
  let count = 0;
  for (const name of (await namesAt(root)).filter(name => /^[a-f0-9]{64}-request\.json$/u.test(name))) {
    const path = join(root, name); await assertSafeTargetChain(projectRoot, path, '重要性恢复记录');
    const record = await read(path);
    if (!record || record.binding?.operationId !== snapshot.operationId || record.binding.inputFingerprint !== snapshot.inputFingerprint
      || !sameJson(record.binding.runFence, snapshot.runFence)) continue;
    if (record.protocolVersion !== 1 || record.phase !== 'importance' || !record.outputSchema || !Array.isArray(record.formIds)) throw new Error('重要性请求恢复记录无效');
    count++;
    if (!record.pending) continue;
    if (['preparing', 'thread_created'].includes(record.pending.phase)) { await commit(() => writeJsonFileAtomic(path, null)); continue; }
    if (!['dispatching', 'running'].includes(record.pending.phase)) throw Object.assign(new Error('重要性派发记录无效'), { outcomeUnknown: true });
    if (!reconcileTurn) return false;
    let result;
    try { result = { output: await reconcileTurn({ threadId: record.pending.threadId, turnId: record.pending.turnId, outputSchema: record.outputSchema }) }; }
    catch (error) {
      if (error.outcomeUnknown !== false) throw error;
      result = { failure: { code: String(error.code ?? 'NARRATIVE_TURN_FAILED'), message: String(error.message).slice(0, 1000),
        outcomeUnknown: false, capacity: isContextCapacityFailure(error) } };
    }
    await commit(() => writeJsonFileAtomic(path, { ...record, identity: record.pending, pending: null, ...result }));
  }
  if (!count) return false;
  await commit(() => resumeReconciledMatching(projectRoot, snapshot));
  return true;
}
