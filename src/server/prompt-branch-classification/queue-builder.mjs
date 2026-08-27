import { spawn as nodeSpawn } from 'node:child_process';

import { projectExecutionChildEnvironment } from '../../../engine/scripts/lib/pipeline_runtime.mjs';
import {
  terminateProcessTree as defaultTerminateProcessTree,
  waitForProcessTreeTermination
} from '../pipeline-task/process-tree.mjs';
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

const canonicalBase64Json = (value, label) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new PromptBranchClassificationError(
      'QUEUE_BUILD_INPUT_INVALID', `${label}缺失或结构无效`
    );
  }
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64');
};

export const runFixedBuildQueue = async ({
  projectRoot,
  nodeRunner,
  buildScript,
  catalogPath,
  signal,
  freezeCandidateRequest = null,
  explicitBuiltinPreset = null,
  scope = null,
  candidateSnapshotReference = null,
  spawnImpl = nodeSpawn,
  terminateProcessTree = defaultTerminateProcessTree
}) => {
  if (freezeCandidateRequest !== null && (scope !== null || candidateSnapshotReference !== null)) {
    throw new PromptBranchClassificationError(
      'QUEUE_BUILD_INPUT_INVALID', '冻结候选与范围建队输入冲突'
    );
  }
  if (explicitBuiltinPreset !== null && freezeCandidateRequest === null) {
    throw new PromptBranchClassificationError(
      'QUEUE_BUILD_INPUT_INVALID', '显式内置提示词预设只能用于冻结候选发现'
    );
  }
  if ((scope === null) !== (candidateSnapshotReference === null)) {
    throw new PromptBranchClassificationError(
      'QUEUE_BUILD_INPUT_INVALID', '范围建队必须同时提供 scope 和冻结候选引用'
    );
  }
  const buildOption = freezeCandidateRequest !== null
    ? '--freeze-candidates-env'
    : scope !== null ? '--scope-env' : null;
  const childEnvironment = {
    ...safeEnvironment(process.env),
    // Classification is project-catalog scoped. The fixed builder must
    // resolve that same Catalog instead of the package fallback.
    KA_PROJECT_PROMPT_CATALOG: catalogPath,
    ...(freezeCandidateRequest !== null ? {
      KA_IMAGE_QUEUE_CANDIDATE_SNAPSHOT_B64: canonicalBase64Json(
        freezeCandidateRequest,
        '冻结候选请求'
      ),
      ...(explicitBuiltinPreset !== null ? {
        KA_IMAGE_QUEUE_EXPLICIT_BUILTIN_PRESET_B64: canonicalBase64Json(
          explicitBuiltinPreset,
          '显式内置提示词预设'
        )
      } : {})
    } : {}),
    ...(scope !== null ? {
      KA_IMAGE_QUEUE_SCOPE_B64: canonicalBase64Json(scope, '内置出图冻结范围'),
      KA_IMAGE_QUEUE_CANDIDATE_SNAPSHOT_B64: canonicalBase64Json(
        candidateSnapshotReference,
        '冻结候选引用'
      )
    } : {})
  };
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
        projectRoot,
        ...(buildOption ? [buildOption] : [])
      ], {
        cwd: projectRoot,
        env: projectExecutionChildEnvironment(childEnvironment),
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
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
    let terminating = false;
    let abortListener = null;
    const finish = (error = null) => {
      if (settled) return;
      settled = true;
      if (abortListener) signal?.removeEventListener?.('abort', abortListener);
      if (error) rejectRun(error);
      else resolveRun();
    };
    const interrupted = (cause = null) => new PromptBranchClassificationError(
      'CLASSIFICATION_INTERRUPTED',
      '提示词分支分类已中断',
      cause
    );
    const terminateForAbort = async () => {
      if (terminating || settled) return;
      terminating = true;
      const childTermination = new Promise((resolveTermination) => {
        child.once('close', resolveTermination);
      });
      try {
        await Promise.all([
          waitForProcessTreeTermination(terminateProcessTree(child, { force: true })),
          childTermination
        ]);
        finish(interrupted(signal?.reason));
      } catch (error) {
        await childTermination;
        finish(interrupted(error));
      }
    };
    child?.stdout?.resume?.();
    child?.stderr?.resume?.();
    child?.once?.('error', (error) => {
      if (signal?.aborted) void terminateForAbort();
      else finish(new PromptBranchClassificationError(
        'QUEUE_BUILD_FAILED', '正式建队脚本执行失败', error
      ));
    });
    child?.once?.('close', (code) => {
      if (signal?.aborted) void terminateForAbort();
      else finish(code === 0 ? null : new PromptBranchClassificationError(
        'QUEUE_BUILD_FAILED', '正式建队脚本未通过校验'
      ));
    });
    if (!child || typeof child.once !== 'function') {
      finish(new PromptBranchClassificationError(
        'QUEUE_BUILD_START_FAILED',
        '无法启动正式建队脚本'
      ));
      return;
    }
    abortListener = () => { void terminateForAbort(); };
    signal?.addEventListener?.('abort', abortListener, { once: true });
    if (signal?.aborted) void terminateForAbort();
  });
};
