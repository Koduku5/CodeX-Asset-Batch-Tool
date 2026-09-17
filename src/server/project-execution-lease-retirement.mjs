import {
  classifyProjectExecutionLease,
  normalizeProjectExecutionLease,
  releaseProjectExecutionLease
} from '../../engine/scripts/lib/pipeline_runtime.mjs';
import { PipelineTaskRunnerError } from './pipeline-task/contracts.mjs';

const invalidLeaseMessages = Object.freeze({
  'project-operation': '项目执行租约无效，请先恢复项目状态',
  'external-asset-registration': '项目执行租约无效，外部资产表未注册'
});

const busy = (message = '该项目已有任务或出图会话正在运行') => {
  throw new PipelineTaskRunnerError('PROJECT_TASK_BUSY', message, { status: 409 });
};

export async function retireInactiveProjectExecutionLease({
  cacheDir,
  leaseValue,
  nowMs,
  assertRetirable,
  context = 'project-operation'
}) {
  if (typeof assertRetirable !== 'function') {
    throw new TypeError('assertRetirable must be a function');
  }
  const invalidMessage = invalidLeaseMessages[context];
  if (!invalidMessage) throw new TypeError('unsupported project execution lease retirement context');

  let lease;
  try {
    lease = normalizeProjectExecutionLease(leaseValue);
  } catch {
    busy(invalidMessage);
  }
  if (await classifyProjectExecutionLease(lease, { nowMs }) === 'active') busy();
  await assertRetirable(lease);
  try {
    await releaseProjectExecutionLease(cacheDir, {
      executionId: lease.executionId,
      owner: lease.owner,
      token: lease.token
    });
  } catch {
    busy('项目执行租约在恢复期间发生变化，请重试');
  }
}
