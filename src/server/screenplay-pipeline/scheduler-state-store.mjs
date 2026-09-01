import { lstat, mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import {
  acquirePipelineLock,
  releasePipelineLock
} from '../../../engine/scripts/lib/pipeline-runtime/lock-protocol.mjs';
import { writeJsonFileAtomic } from '../storage/atomic-json-file.mjs';
import { fail } from './contracts.mjs';
import {
  initialSchedulerState,
  MAX_SCHEDULER_STATE_BYTES,
  schedulerStatePaths,
  validateSchedulerState
} from './scheduler-state-schema.mjs';

const LOCK_RETRY_DELAY_MS = 10;
const STATE_MUTATIONS = new Map();
const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

export const readSchedulerStateDocument = async (workspaceRoot) => {
  const target = schedulerStatePaths(workspaceRoot).state;
  try {
    const info = await lstat(target);
    if (!info.isFile() || info.isSymbolicLink()
      || info.size < 1 || info.size > MAX_SCHEDULER_STATE_BYTES) {
      fail('SCREENPLAY_SCHEDULER_STATE_INVALID', '剧本全局调度状态不是有界普通文件');
    }
    return validateSchedulerState(JSON.parse(await readFile(target, 'utf8')));
  } catch (error) {
    if (error?.code === 'ENOENT') return initialSchedulerState();
    if (error?.code === 'SCREENPLAY_SCHEDULER_STATE_INVALID') throw error;
    fail('SCREENPLAY_SCHEDULER_STATE_INVALID', '剧本全局调度状态无法读取', error);
  }
};

const writeSchedulerStateDocument = async (workspaceRoot, value) => {
  const validated = validateSchedulerState(value);
  if (Buffer.byteLength(JSON.stringify(validated), 'utf8') > MAX_SCHEDULER_STATE_BYTES) {
    fail('SCREENPLAY_SCHEDULER_STATE_INVALID', '剧本全局调度状态超过持久上限');
  }
  const target = schedulerStatePaths(workspaceRoot).state;
  await mkdir(dirname(target), { recursive: true });
  await writeJsonFileAtomic(target, validated);
  return validated;
};

export const withSchedulerStateMutation = async (
  workspaceRoot,
  operation,
  { authorizeWait = async () => {} } = {}
) => {
  const target = schedulerStatePaths(workspaceRoot).mutationLock;
  const previous = STATE_MUTATIONS.get(target) ?? Promise.resolve();
  const mutate = async () => {
    let lock = null;
    for (let attempt = 0; lock === null; attempt += 1) {
      await authorizeWait();
      try {
        lock = await acquirePipelineLock(target, {
          kind: 'screenplay_scheduler_state', key: 'global', leaseMode: 'transient'
        }, {
          checkTransaction: false,
          recoverStale: attempt % 100 === 0
        });
      } catch (error) {
        if (error?.code !== 'PIPELINE_LOCKED') throw error;
        await authorizeWait();
        await wait(LOCK_RETRY_DELAY_MS);
      }
    }
    try {
      const state = await readSchedulerStateDocument(workspaceRoot);
      const mutated = await operation(state);
      if (mutated.changed) await writeSchedulerStateDocument(workspaceRoot, state);
      return mutated.value;
    } finally {
      await releasePipelineLock(target, { token: lock.token });
    }
  };
  const waitForPrevious = async () => {
    while (true) {
      await authorizeWait();
      const settled = await Promise.race([
        previous.then(() => true),
        wait(LOCK_RETRY_DELAY_MS).then(() => false)
      ]);
      if (settled) return;
    }
  };
  const result = waitForPrevious().then(mutate);
  const tail = result.then(() => undefined, () => undefined);
  STATE_MUTATIONS.set(target, tail);
  return result.finally(() => {
    if (STATE_MUTATIONS.get(target) === tail) STATE_MUTATIONS.delete(target);
  });
};
