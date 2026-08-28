import { createProjectExecutionId } from '../../../engine/scripts/lib/pipeline_runtime.mjs';
import {
  createImagegenDispatchTicket,
  removeImagegenDispatchTicket
} from './dispatch-ticket.mjs';
import {
  CodexImagegenHandoffError,
  fail,
  makeHandoffText
} from './contracts.mjs';
import { validateProjectRoot } from './state-inspection.mjs';

const serializeProjectRootIdentity = (identity) => {
  if (!identity || ['dev', 'ino', 'birthtimeMs']
    .some((field) => typeof identity[field] !== 'number' || !Number.isFinite(identity[field]))) {
    fail('PROJECT_ROOT_UNSAFE', '项目根身份快照无效', { status: 403 });
  }
  return `${identity.dev}:${identity.ino}:${identity.birthtimeMs}`;
};

export const createNativeImagegenDispatchOperations = ({
  inspect,
  resolveProjectRoot,
  resolveWorkerScriptsRoot,
  resolveOrchestratorWorkingDirectory,
  beginProjectExecution
}) => {
  const resolveNativeWorkerContext = async ({ projectId } = {}) => {
    const project = await validateProjectRoot(projectId, resolveProjectRoot);
    const [scriptsRoot, workingDirectory] = await Promise.all([
      resolveWorkerScriptsRoot(project.path),
      resolveOrchestratorWorkingDirectory({ ...project, projectId })
    ]);
    return Object.freeze({
      projectId,
      projectRoot: project.path,
      projectName: project.displayName,
      softwareScriptsRoot: scriptsRoot,
      workingDirectory
    });
  };

  const createNativeBridgeHandoff = async (request) => {
    const { project, storage, summary } = await inspect(request);
    if (summary.status !== 'ready') {
      fail('HANDOFF_NOT_READY', summary.message || '项目尚不能交给 Codex 执行内置出图');
    }
    const executionId = createProjectExecutionId();
    const [scriptsRoot, workingDirectory] = await Promise.all([
      resolveWorkerScriptsRoot(project.path),
      resolveOrchestratorWorkingDirectory({ ...project, projectId: request.projectId })
    ]);
    let ticketPath = null;
    try {
      ({ ticketPath } = await createImagegenDispatchTicket({
        storage,
        projectId: request.projectId,
        projectName: project.displayName,
        projectRoot: project.path,
        softwareScriptsRoot: scriptsRoot,
        executionId,
        concurrency: summary.concurrency.configured,
        workerCount: Math.max(1, Math.min(
          summary.concurrency.effective,
          summary.counts.pending + summary.counts.active
        ))
      }));
      await beginProjectExecution({ projectId: request.projectId, executionId });
    } catch (error) {
      if (ticketPath) {
        await removeImagegenDispatchTicket({ storage, executionId }).catch(() => {});
      }
      if (error instanceof CodexImagegenHandoffError) throw error;
      fail('HANDOFF_PREPARATION_FAILED', '内置 ImageGen 调度票据未能安全建立', {
        status: 503,
        cause: error
      });
    }
    return Object.freeze({
      handoffText: makeHandoffText({ ticketPath }),
      workingDirectory
    });
  };

  // Server-owned App Server sidecar entry. It intentionally creates no
  // controller ticket and exposes no runnable prompt: the production
  // coordinator must obtain an account scheduler grant before starting the
  // first turn.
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

  return Object.freeze({
    createNativeBridgeHandoff,
    createManagedImagegenExecution,
    resolveNativeWorkerContext
  });
};
