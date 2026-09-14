import { readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { screenplayPipelinePaths } from './contracts.mjs';
import { readBoundedImmutableJson } from './immutable-json-store-support.mjs';
import { writeJsonFileAtomic } from '../storage/atomic-json-file.mjs';
import { assertSafeTargetChain } from '../software-workspace/path-safety.mjs';

export const matchingCheckpointRoot = root => join(dirname(screenplayPipelinePaths(root).formalAssets), 'asset-matching', 'decisions');

export const createMatchingFailureGate = () => {
  const failing = new Set(), waiters = new Set();
  let stopped = null;
  const notify = () => { for (const wake of waiters) wake(); waiters.clear(); };
  return {
    async enter(key, { isolatePeerFailure = false } = {}) {
      while (!stopped && failing.size && !failing.has(key)) await new Promise(resolve => waiters.add(resolve));
      if (stopped && isolatePeerFailure) throw Object.assign(new Error('前面的任务尚未解决，当前请求保持排队',
        { cause: stopped }), { code: 'MATCHING_PEER_BLOCKED' });
      if (stopped) throw stopped;
    },
    failed(key) { failing.add(key); },
    recovered(key) { failing.delete(key); notify(); },
    stop(error) { if (!stopped || error.outcomeUnknown) stopped = error; notify(); }
  };
};

const validate = state => {
  if (!state || state.protocolVersion !== 1 || !Number.isSafeInteger(state.failures) || state.failures < 0
    || !Number.isSafeInteger(state.failureLimit) || state.failureLimit < 6 || state.failures > state.failureLimit
    || !Array.isArray(state.retryRequests) || state.retryRequests.some(id => typeof id !== 'string')) {
    throw Object.assign(new Error('消解重试记录无效'), { code: 'MATCHING_RETRY_STATE_INVALID' });
  }
  return state;
};
// Called under the project merge/control locks, before unblocking the outer run.
// Partial writes are replayable; successful result checkpoints are never removed.
export async function grantMatchingRetries(projectRoot, operationId) {
  const root = matchingCheckpointRoot(projectRoot);
  await assertSafeTargetChain(projectRoot, root, '消解重试记录');
  let names;
  try { names = await readdir(root); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
  for (const name of names.filter(name => /^[a-f0-9]{64}-retry\.json$/u.test(name))) {
    const path = join(root, name);
    await assertSafeTargetChain(projectRoot, path, '消解重试记录');
    const state = validate(await readBoundedImmutableJson(path, { errorCode: 'MATCHING_RETRY_STATE_INVALID', label: '消解重试记录' }));
    if (state.failures < state.failureLimit && !state.finalReviewBlocked || state.retryRequests.includes(operationId)) continue;
    await writeJsonFileAtomic(path, { ...state, failureLimit: Math.max(state.failureLimit, state.failures + 1),
      ...(state.finalReviewBlocked ? { finalReviewBlocked: false } : {}), retryRequests: [...state.retryRequests, operationId] });
  }
}
