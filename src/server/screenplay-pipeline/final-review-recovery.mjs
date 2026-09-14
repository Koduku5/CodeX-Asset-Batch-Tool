import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { matchingCheckpointRoot } from './matching-retries.mjs';
import { readBoundedImmutableJson } from './immutable-json-store-support.mjs';
import { assertSafeTargetChain } from '../software-workspace/path-safety.mjs';
import { writeJsonFileAtomic } from '../storage/atomic-json-file.mjs';
import { finalExternalComparisons, validateResolutionResult } from './resolution-contracts.mjs';

// Called by explicit retry under the merge/control locks. Reuse the exact
// completed receipt rejected by the former external-comparison prohibition.
// No model calls, no failure-budget reset, no edits to the original receipt.
export async function recoverRejectedFinalReviews(projectRoot, bindings) {
  const root = matchingCheckpointRoot(projectRoot);
  await assertSafeTargetChain(projectRoot, root, '最终核对答卷恢复');
  let names;
  try { names = await readdir(root); } catch (error) { if (error.code === 'ENOENT') return 0; throw error; }
  const read = async name => {
    const path = join(root, name);
    await assertSafeTargetChain(projectRoot, path, '最终核对答卷恢复');
    try { return await readBoundedImmutableJson(path, { errorCode: 'MATCHING_RETRY_STATE_INVALID', label: '最终核对答卷' }); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  };
  const rejected = new Set();
  for (const name of names.filter(name => /^[a-f0-9]{64}-retry\.json$/u.test(name))) {
    const family = await read(name);
    const formerExternalRule = family?.lastError?.code === 'MATCHING_TASK_OUTPUT_INVALID'
      && family.lastError.message === '最后裁决不能留下未完成的组外比较';
    const unboundVersion = family?.lastError?.code === 'SERIES_VISUAL_INVALID'
      && family.lastError.message === '非复用项不得绑定历史视觉';
    if (!formerExternalRule && !unboundVersion) continue;
    for (const key of family.chargedRequests ?? []) if (/^[a-f0-9]{64}-request$/u.test(key)) rejected.add(key);
  }
  let recovered = 0;
  for (const key of rejected) {
    const receipt = await read(key + '.json');
    if (!receipt || receipt.protocolVersion !== 2 || receipt.pending || receipt.failure
      || !Array.isArray(receipt.tasks) || !Array.isArray(receipt.output?.results)
      || !bindings.some(binding => binding.operationId === receipt.binding?.operationId
        && binding.inputFingerprint === receipt.binding?.inputFingerprint)) continue;
    for (const task of receipt.tasks) {
      if (!task.validation?.finalReview || task.validation.kind !== 'resolution'
        || !/^[a-f0-9]{64}$/u.test(task.resultKey) || await read(task.resultKey + '.json')) continue;
      if (task.validation.invocation?.inputFingerprint !== receipt.binding.inputFingerprint) continue;
      const answers = receipt.output.results.filter(result => result.taskId === task.taskId);
      if (answers.length !== 1) continue;
      let result;
      try { result = validateResolutionResult(answers[0], task.validation); }
      catch { continue; } // Other real contract failures remain explicit failures.
      const normalizedVersion = answers[0].operations.some(op => op.decision !== 'reuse'
        && op.visualId === '' && op.visualVersion !== 0);
      if (!finalExternalComparisons(result, task.validation).length && !normalizedVersion) continue;
      const path = join(root, task.resultKey + '.json');
      await assertSafeTargetChain(projectRoot, path, '最终核对答卷恢复');
      await writeJsonFileAtomic(path, result);
      recovered++;
    }
  }
  return recovered;
}
