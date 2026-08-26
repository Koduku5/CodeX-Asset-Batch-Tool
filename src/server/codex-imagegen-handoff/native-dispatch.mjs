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

  return Object.freeze({ createNativeBridgeHandoff, resolveNativeWorkerContext });
};
