import { spawn as nodeSpawn } from 'node:child_process';

import { projectExecutionChildEnvironment } from '../../../engine/scripts/lib/pipeline_runtime.mjs';
import {
  PromptBranchClassificationError
} from './contracts.mjs';

const safeEnvironment = (source) => {
  const allowed = new Set([
    'ALLUSERSPROFILE', 'APPDATA', 'COMSPEC', 'HOMEDRIVE', 'HOMEPATH', 'LOCALAPPDATA',
    'NUMBER_OF_PROCESSORS', 'OS', 'PATH', 'PATHEXT', 'PROCESSOR_ARCHITECTURE',
    'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'SYSTEMDRIVE', 'SYSTEMROOT',
    'TEMP', 'TMP', 'USERDOMAIN', 'USERNAME', 'USERPROFILE', 'WINDIR'
  ]);
  return Object.fromEntries(Object.entries(source).filter(([key, value]) => (
    allowed.has(key.toUpperCase()) && typeof value === 'string'
  )));
};

export const runFixedBuildQueue = async ({
  projectRoot,
  nodeRunner,
  buildScript,
  catalogPath,
  signal,
  spawnImpl = nodeSpawn
}) => {
  await new Promise((resolveRun, rejectRun) => {
    let child;
    try {
      child = spawnImpl('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        nodeRunner,
        '-ProjectRoot',
        projectRoot,
        buildScript,
        projectRoot
      ], {
        cwd: projectRoot,
        env: projectExecutionChildEnvironment({
          ...safeEnvironment(process.env),
          // Classification is project-catalog scoped. The fixed builder must
          // resolve that same Catalog instead of the package fallback.
          KA_PROJECT_PROMPT_CATALOG: catalogPath
        }),
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        signal
      });
    } catch (error) {
      rejectRun(new PromptBranchClassificationError(
        'QUEUE_BUILD_START_FAILED',
        '无法启动正式建队脚本',
        error
      ));
      return;
    }
    let settled = false;
    const finish = (error = null) => {
      if (settled) return;
      settled = true;
      if (error) rejectRun(error);
      else resolveRun();
    };
    child?.stdout?.resume?.();
    child?.stderr?.resume?.();
    child?.once?.('error', (error) => finish(new PromptBranchClassificationError(
      signal?.aborted ? 'CLASSIFICATION_INTERRUPTED' : 'QUEUE_BUILD_FAILED',
      signal?.aborted ? '提示词分支分类已中断' : '正式建队脚本执行失败',
      error
    )));
    child?.once?.('close', (code) => finish(code === 0 ? null : new PromptBranchClassificationError(
      'QUEUE_BUILD_FAILED',
      '正式建队脚本未通过校验'
    )));
    if (!child || typeof child.once !== 'function') {
      finish(new PromptBranchClassificationError(
        'QUEUE_BUILD_START_FAILED',
        '无法启动正式建队脚本'
      ));
    }
  });
};
