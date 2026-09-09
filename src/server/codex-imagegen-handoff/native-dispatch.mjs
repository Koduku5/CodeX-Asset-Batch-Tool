import { createProjectExecutionId } from '../../../engine/scripts/lib/pipeline_runtime.mjs';
import { CodexImagegenHandoffError, fail } from './contracts.mjs';
const serializeProjectRootIdentity = (identity) => {
  if (!identity || ['dev', 'ino', 'birthtimeMs']
    .some((field) => typeof identity[field] !== 'number' || !Number.isFinite(identity[field]))) {
    fail('PROJECT_ROOT_UNSAFE', '项目根身份快照无效', { status: 403 });
  }
  return `${identity.dev}:${identity.ino}:${identity.birthtimeMs}`;
};

export const createNativeImagegenDispatchOperations = ({ inspect, beginProjectExecution }) => {
  const createManagedImagegenExecution = async (request) => {
    const { project, summary } = await inspect(request);
    if (summary.status !== 'ready') {
      fail('HANDOFF_NOT_READY', summary.message || '项目尚不能由 App Server 接管内置出图');
    }
    const executionId = createProjectExecutionId();
    let executionLease;
    try {
      executionLease = await beginProjectExecution({ projectId: request.projectId, executionId });
    } catch (error) {
      if (error instanceof CodexImagegenHandoffError) throw error;
      fail('MANAGED_EXECUTION_PREPARATION_FAILED', '内置 ImageGen 执行租约未能安全建立', {
        status: 503,
        cause: error
      });
    }
    const configured = summary.concurrency?.configured ?? 1;
    const available = Math.max(0, (summary.counts?.pending ?? 0) + (summary.counts?.active ?? 0));
    return Object.freeze({
      lane: 'generation',
      projectId: request.projectId,
      projectRoot: project.path,
      projectRootIdentity: serializeProjectRootIdentity(project.identity),
      projectName: project.displayName,
      executionId,
      executionLease,
      // Project-local effective AIMD is legacy-only. The managed sidecar keeps
      // the user's configured slot preference while the account scheduler is
      // the sole authority that decides how many turns may actually run.
      concurrency: Object.freeze({ configured }),
      workerCount: Math.max(1, Math.min(4, configured, available || 1))
    });
  };

  return Object.freeze({ createManagedImagegenExecution });
};
