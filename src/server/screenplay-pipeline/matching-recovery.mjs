import { readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { validateMatch } from './matching-validation.mjs';
import { matchingCheckpointRoot } from './matching-retries.mjs';
import { readBoundedImmutableJson } from './immutable-json-store-support.mjs';
import { writeJsonFileAtomic } from '../storage/atomic-json-file.mjs';
import { assertSafeTargetChain } from '../software-workspace/path-safety.mjs';
import { sameJson } from './first-merge-contracts.mjs';
import { resumeReconciledMatching } from './merge-execution-state.mjs';
import { isContextCapacityFailure } from './context-capacity-failure.mjs';
import { settleResolutionRequest } from './resolution-requests.mjs';
import { validateResolutionResult } from './resolution-contracts.mjs';

// This runs under the merge claim, before another matching worker may dispatch.
// Importance has a separate execution boundary; its unknown outcome cannot be
// cleared merely because all earlier matching requests have finished.
export async function recoverMatchingExecution({ projectRoot, snapshot, sourceFingerprint, reconcileTurn,
  commit = operation => operation() }) {
  const root = matchingCheckpointRoot(projectRoot);
  const read = async path => {
    await assertSafeTargetChain(projectRoot, path, '消解恢复记录');
    try { return await readBoundedImmutableJson(path, { errorCode: 'MATCHING_RETRY_STATE_INVALID', label: '消解恢复记录' }); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  };
  const progress = await read(join(dirname(root), 'progress.json'));
  if (snapshot.stage !== 'turn_started' || progress?.phase !== 'matching'
    || progress.sourceFingerprint !== sourceFingerprint || !sameJson(progress.runFence, snapshot.runFence)) return false;
  await assertSafeTargetChain(projectRoot, root, '消解恢复记录');
  let names;
  try { names = await readdir(root); } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  let count = 0;
  for (const name of names.filter(name => /^[a-f0-9]{64}-request\.json$/u.test(name))) {
    const path = join(root, name);
    let record = await read(path);
    if (!record || record.binding?.operationId !== snapshot.operationId
      || record.binding.inputFingerprint !== snapshot.inputFingerprint || !sameJson(record.binding.runFence, snapshot.runFence)) continue;
    count++;
    if (record.protocolVersion !== 2 || !Array.isArray(record.tasks) || !record.tasks.length || !record.outputSchema
      || record.tasks.some(task => !/^[a-f0-9]{64}$/u.test(task.resultKey) || !Array.isArray(task.familyKeys)
        || task.familyKeys.some(key => !/^[a-f0-9]{64}$/u.test(key)) || !task.validation)) {
      throw Object.assign(new Error('消解共载请求恢复记录无效'), { code: 'MATCHING_RETRY_STATE_INVALID' });
    }
    if (record.settled) continue;
    if (record.pending) {
      if (['preparing', 'thread_created'].includes(record.pending.phase)) {
        await commit(() => writeJsonFileAtomic(path, null));
        continue;
      }
      if (!['dispatching', 'running'].includes(record.pending.phase)) {
        throw Object.assign(new Error('消解共载请求派发状态无效'), { outcomeUnknown: true });
      }
      if (!reconcileTurn) return false;
      try {
        const output = await reconcileTurn({ threadId: record.pending.threadId, turnId: record.pending.turnId,
          outputSchema: record.outputSchema });
        record = { ...record, identity: record.pending, pending: null, output };
      } catch (error) {
        if (error.outcomeUnknown !== false) throw error;
        record = { ...record, identity: record.pending, pending: null, failure: { code: String(error.code ?? 'MERGE_AGENT_FAILURE'),
          message: String(error.message).slice(0, 512) } };
      }
      await commit(() => writeJsonFileAtomic(path, record));
    }
    await settleResolutionRequest({ requestKey: name.slice(0, -5), record, validateResult: validateResolutionResult,
      readCheckpoint: key => read(join(root, `${key}.json`)),
      writeCheckpoint: (key, value) => commit(() => writeJsonFileAtomic(join(root, `${key}.json`), value)) });
  }
  for (const name of names.filter(name => /^[a-f0-9]{64}-retry\.json$/u.test(name))) {
    const path = join(root, name), state = await read(path), record = state?.invocationRecord;
    if (!record || record.operationId !== snapshot.operationId || record.inputFingerprint !== snapshot.inputFingerprint
      || !sameJson(record.runFence, snapshot.runFence)) continue;
    count++;
    if (!/^[a-f0-9]{64}$/u.test(record.resultKey) || !record.outputSchema || !record.validation || state.protocolVersion !== 1
      || !Number.isSafeInteger(state.failures) || state.failures < 0
      || !Number.isSafeInteger(state.failureLimit) || state.failureLimit < 6 || state.failures > state.failureLimit) {
      throw Object.assign(new Error('消解恢复记录无效'), { code: 'MATCHING_RETRY_STATE_INVALID' });
    }
    if (!state.pending) continue;
    const pending = state.pending;
    if (!['preparing', 'thread_created', 'dispatching', 'running'].includes(pending.phase)) {
      throw Object.assign(new Error('消解派发状态无效'), { outcomeUnknown: true });
    }
    let output = await read(join(root, `${record.resultKey}.json`));
    let failure = null;
    if (!output && ['dispatching', 'running'].includes(pending.phase)) {
      if (!reconcileTurn) return false;
      try { output = await reconcileTurn({ threadId: pending.threadId, turnId: pending.turnId, outputSchema: record.outputSchema }); }
      catch (error) {
        if (error.outcomeUnknown !== false) throw error;
        failure = error;
      }
    }
    if (output) {
      try { output = validateMatch(output, record.outputSchema, record.validation.members, record.validation.input); }
      catch (error) { failure = error; }
      if (!failure) await commit(() => writeJsonFileAtomic(join(root, `${record.resultKey}.json`), output));
    }
    const charged = failure && !isContextCapacityFailure(failure);
    await commit(() => writeJsonFileAtomic(path, { ...state, pending: null,
      failures: state.failures + (charged ? 1 : 0),
      ...(charged ? { lastError: { code: String(failure.code ?? 'MERGE_AGENT_FAILURE'),
        message: String(failure.message).slice(0, 512) } } : {}) }));
  }
  if (!count) return false;
  await commit(() => resumeReconciledMatching(projectRoot, snapshot));
  return true;
}
