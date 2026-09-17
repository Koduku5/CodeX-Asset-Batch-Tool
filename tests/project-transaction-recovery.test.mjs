import assert from 'node:assert/strict';
import test from 'node:test';

import { PipelineTransactionProtocolError } from '../engine/scripts/lib/pipeline-runtime/transaction-protocol.mjs';
import { recoverProjectTransaction } from '../src/server/project-transaction-recovery.mjs';

test('project transaction recovery preserves success and the two fail-closed meanings', async (context) => {
  let recoveredRoot = null;
  await recoverProjectTransaction({
    cacheDir: 'project-cache',
    recoverTransaction: async (cacheDir) => { recoveredRoot = cacheDir; }
  });
  assert.equal(recoveredRoot, 'project-cache');

  await context.test('live owner remains a retryable busy project', async () => {
    await assert.rejects(
      recoverProjectTransaction({
        cacheDir: 'project-cache',
        recoverTransaction: async () => {
          throw new PipelineTransactionProtocolError(
            'Pipeline transaction is still owned by a live process: test'
          );
        }
      }),
      (error) => error.code === 'PROJECT_TASK_BUSY'
        && error.status === 409
        && error.message === '该项目已有任务或出图会话正在运行'
    );
  });

  for (const scenario of [
    {
      context: 'project-operation',
      message: '项目事务恢复失败，请检查项目状态后重试'
    },
    {
      context: 'external-asset-registration',
      message: '项目事务恢复失败，外部资产表未注册'
    }
  ]) {
    await context.test(scenario.context, async () => {
      await assert.rejects(
        recoverProjectTransaction({
          cacheDir: 'project-cache',
          context: scenario.context,
          recoverTransaction: async () => {
            throw new PipelineTransactionProtocolError(
              'Pipeline transaction journal structure is invalid'
            );
          }
        }),
        (error) => error.code === 'PROJECT_TRANSACTION_RECOVERY_FAILED'
          && error.status === 503
          && error.message === scenario.message
      );
    });
  }
});
