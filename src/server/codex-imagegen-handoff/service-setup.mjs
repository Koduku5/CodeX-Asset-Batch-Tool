import {
  canonicalSoftwareScriptsRoot,
  resolveSoftwareScriptFile
} from '../software-runtime-layout.mjs';
import { fail } from './contracts.mjs';

export const createCodexImagegenHandoffSetup = ({
  releaseProjectExecution,
  softwareScriptsRoot
}) => {
  const releaseBuiltinExecution = async ({ projectId, cacheDir, storage, execution }) => {
    const released = await releaseProjectExecution({
      projectId,
      cacheDir,
      executionId: execution.executionId,
      owner: execution.owner,
      token: execution.token
    });
    return released;
  };

  const resolveWorkerScriptsRoot = async (projectRoot) => {
    try {
      const scriptsRoot = await canonicalSoftwareScriptsRoot(softwareScriptsRoot, { projectRoot });
      await Promise.all([
        resolveSoftwareScriptFile(scriptsRoot, ['commands', 'node.ps1']),
        resolveSoftwareScriptFile(scriptsRoot, ['pipeline', 'pause_current_image_job.mjs'])
      ]);
      return scriptsRoot;
    } catch (error) {
      fail('SOFTWARE_SCRIPTS_UNAVAILABLE', '内置 ImageGen 软件脚本根不可用', { status: 503, cause: error });
    }
  };

  return Object.freeze({
    releaseBuiltinExecution,
    resolveWorkerScriptsRoot
  });
};
