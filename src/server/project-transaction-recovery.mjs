import { PipelineTransactionProtocolError } from '../../engine/scripts/lib/pipeline-runtime/transaction-protocol.mjs';
import { PipelineTaskRunnerError } from './pipeline-task/contracts.mjs';

const failureMessages = Object.freeze({
  'project-operation': '项目事务恢复失败，请检查项目状态后重试',
  'external-asset-registration': '项目事务恢复失败，外部资产表未注册'
});

export async function recoverProjectTransaction({
  cacheDir,
  recoverTransaction,
  context = 'project-operation'
}) {
  if (typeof recoverTransaction !== 'function') {
    throw new TypeError('recoverTransaction must be a function');
  }
  const failureMessage = failureMessages[context];
  if (!failureMessage) throw new TypeError('unsupported project transaction recovery context');
  try {
    await recoverTransaction(cacheDir);
  } catch (error) {
    if (error instanceof PipelineTransactionProtocolError
      && /still owned by a live process/u.test(error.message)) {
      throw new PipelineTaskRunnerError(
        'PROJECT_TASK_BUSY',
        '该项目已有任务或出图会话正在运行',
        { status: 409 }
      );
    }
    throw new PipelineTaskRunnerError(
      'PROJECT_TRANSACTION_RECOVERY_FAILED',
      failureMessage,
      { status: 503 }
    );
  }
}
