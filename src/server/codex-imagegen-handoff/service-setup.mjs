import { resolve } from 'node:path';
import { inspectSoftwareSkills } from '../codex-agent/software-skill-integrity.mjs';
import { isOutside } from '../codex-agent/path-safety.mjs';
import {
  canonicalSoftwareScriptsRoot,
  resolveSoftwareScriptFile
} from '../software-runtime-layout.mjs';
import { fail } from './contracts.mjs';
import { removeImagegenDispatchTicket } from './dispatch-ticket.mjs';

export const createCodexImagegenHandoffSetup = ({
  releaseProjectExecution,
  softwareScriptsRoot,
  softwareSkillsRoot,
  prepareOrchestratorWorkspace
}) => {
  const releaseBuiltinExecution = async ({ projectId, cacheDir, storage, execution }) => {
    const released = await releaseProjectExecution({
      projectId,
      cacheDir,
      executionId: execution.executionId,
      owner: execution.owner,
      token: execution.token
    });
    if (released === true) {
      await removeImagegenDispatchTicket({ storage, executionId: execution.executionId }).catch(() => {});
    }
    return released;
  };

  const resolveWorkerScriptsRoot = async (projectRoot) => {
    try {
      const scriptsRoot = await canonicalSoftwareScriptsRoot(softwareScriptsRoot, { projectRoot });
      await Promise.all([
        resolveSoftwareScriptFile(scriptsRoot, ['commands', 'node.ps1']),
        resolveSoftwareScriptFile(scriptsRoot, ['pipeline', 'imagegen_worker.mjs']),
        resolveSoftwareScriptFile(scriptsRoot, ['pipeline', 'record_imagegen_prompt_evidence.mjs'])
      ]);
      return scriptsRoot;
    } catch (error) {
      fail('SOFTWARE_SCRIPTS_UNAVAILABLE', '内置 ImageGen 软件脚本根不可用', { status: 503, cause: error });
    }
  };

  const resolveOrchestratorWorkingDirectory = async (project) => {
    try {
      const skills = await inspectSoftwareSkills(resolve(softwareSkillsRoot, 'registry.json'));
      if (!isOutside(project.path, skills.skillsRoot) || !isOutside(skills.skillsRoot, project.path)) {
        throw new Error('software Skills overlap the project root');
      }
      return prepareOrchestratorWorkspace
        ? await prepareOrchestratorWorkspace({
            projectId: project.projectId,
            projectName: project.displayName,
            projectRoot: project.path
          })
        : skills.skillsRoot;
    } catch (error) {
      fail('SOFTWARE_SKILLS_UNAVAILABLE', '内置 ImageGen 调度 Skill 不可用', { status: 503, cause: error });
    }
  };

  return Object.freeze({
    releaseBuiltinExecution,
    resolveOrchestratorWorkingDirectory,
    resolveWorkerScriptsRoot
  });
};
