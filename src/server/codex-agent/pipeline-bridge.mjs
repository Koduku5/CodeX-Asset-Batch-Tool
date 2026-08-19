import { spawn } from 'node:child_process';

import { projectExecutionChildEnvironment } from '../../../engine/scripts/lib/pipeline_runtime.mjs';
import {
  DEFAULT_SOFTWARE_SCRIPTS_ROOT,
  resolveSoftwareScriptFile
} from '../software-runtime-layout.mjs';
import { parseAgentJson } from './result-validation.mjs';
import { sanitizeAgentText, workerError } from './worker-errors.mjs';

const MAX_PIPELINE_COMMAND_OUTPUT_BYTES = 64 * 1024;

const runControlledProcess = ({
  executable, argumentsList, cwd, input = null, signal, onActivity,
  maxOutputBytes = MAX_PIPELINE_COMMAND_OUTPUT_BYTES
}) => new Promise((resolve, reject) => {
  let stdout = Buffer.alloc(0);
  let stderr = Buffer.alloc(0);
  let settled = false;
  const child = spawn(executable, argumentsList, {
    cwd,
    env: projectExecutionChildEnvironment(process.env),
    windowsHide: true,
    signal,
    stdio: ['pipe', 'pipe', 'pipe']
  });
  const append = (current, chunk) => {
    const combined = Buffer.concat([current, Buffer.from(chunk)]);
    return combined.length > maxOutputBytes
      ? combined.subarray(combined.length - maxOutputBytes)
      : combined;
  };
  child.stdout.on('data', (chunk) => {
    stdout = append(stdout, chunk);
    onActivity?.();
  });
  child.stderr.on('data', (chunk) => {
    stderr = append(stderr, chunk);
    onActivity?.();
  });
  child.once('error', (error) => {
    if (settled) return;
    settled = true;
    reject(error);
  });
  child.once('close', (code, closeSignal) => {
    if (settled) return;
    settled = true;
    if (code === 0 && !closeSignal) {
      resolve(stdout.toString('utf8'));
      return;
    }
    reject(new Error(`pipeline command exited with ${closeSignal ? `signal ${closeSignal}` : `code ${code ?? 1}`}: ${stderr.toString('utf8')}`));
  });
  child.stdin.on('error', () => {});
  if (input === null) child.stdin.end();
  else child.stdin.end(input, 'utf8');
});

export const runProjectPipelineScript = async ({
  projectRoot,
  softwareScriptsRoot = DEFAULT_SOFTWARE_SCRIPTS_ROOT,
  runtime, script, argumentsList, input, signal, onActivity, label,
  errorCode = 'ANALYSIS_PIPELINE_FAILED',
  maxOutputBytes = MAX_PIPELINE_COMMAND_OUTPUT_BYTES
}) => {
  try {
    const runner = await resolveSoftwareScriptFile(
      softwareScriptsRoot,
      ['commands', `${runtime}.ps1`]
    );
    const scriptPath = await resolveSoftwareScriptFile(
      softwareScriptsRoot,
      ['pipeline', script]
    );
    return await runControlledProcess({
      executable: 'powershell.exe',
      argumentsList: [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
        runner,
        ...(runtime === 'node' ? ['-ProjectRoot', projectRoot] : []),
        scriptPath, projectRoot, ...argumentsList
      ],
      cwd: projectRoot,
      input,
      signal,
      onActivity,
      maxOutputBytes
    });
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error;
    const detail = sanitizeAgentText(error?.message, projectRoot)
      .replace(/^pipeline command exited with (?:signal \S+|code \d+):\s*/iu, '')
      .replace(/\s+/gu, ' ')
      .slice(0, 240);
    throw workerError(errorCode, `${label}失败${detail ? `：${detail}` : ''}`, error);
  }
};

const parsePipelineReceipt = (text, label) => {
  const value = parseAgentJson(text, label);
  if (value?.ok !== true) throw workerError('ANALYSIS_PIPELINE_FAILED', `${label}未返回成功状态`);
  return value;
};

export const commitEpisodeCandidatesDefault = async ({
  projectRoot, softwareScriptsRoot, episode, analysis, signal, onActivity
}) => {
  try {
    return parsePipelineReceipt(await runProjectPipelineScript({
      projectRoot, softwareScriptsRoot, runtime: 'python', script: 'write_episode_candidates.py',
      argumentsList: [String(episode)], input: JSON.stringify(analysis), signal, onActivity,
      label: `第 ${episode} 集候选写入`
    }), `第 ${episode} 集候选写入脚本`);
  } catch (error) {
    if (error?.code === 'ANALYSIS_PIPELINE_FAILED'
      && /候选回执质量不合格/u.test(error?.message ?? '')) {
      throw workerError('INVALID_AGENT_RESULT', error.message, error);
    }
    throw error;
  }
};

export const inspectEpisodeCandidatesDefault = async ({ projectRoot, softwareScriptsRoot, signal, onActivity }) => (
  parsePipelineReceipt(await runProjectPipelineScript({
    projectRoot, softwareScriptsRoot, runtime: 'python', script: 'inspect_episode_candidates.py',
    argumentsList: [], signal, onActivity, label: '候选检查点校验'
  }), '候选检查点校验脚本')
);

export const updateParallelAnalysisProgressDefault = async ({
  projectRoot, softwareScriptsRoot, event, argumentsList = [], completedEpisodes = null, signal, onActivity
}) => parsePipelineReceipt(await runProjectPipelineScript({
  projectRoot, softwareScriptsRoot,
  runtime: 'python',
  script: 'update_parallel_analysis_progress.py',
  argumentsList: [event, ...argumentsList.map(String)],
  input: completedEpisodes === null ? null : JSON.stringify({ completedEpisodes }),
  signal,
  onActivity,
  label: `并发分析进度 ${event}`
}), '并发分析进度脚本');

export const prepareCoreferenceCasesDefault = async ({ projectRoot, softwareScriptsRoot, signal, onActivity }) => (
  parsePipelineReceipt(await runProjectPipelineScript({
    projectRoot, softwareScriptsRoot, runtime: 'python', script: 'prepare_asset_coreference.py',
    argumentsList: [], signal, onActivity, label: '身份与视觉形态案件准备'
  }), '身份与视觉形态案件准备脚本')
);

export const prepareSemanticBridgesDefault = async ({ projectRoot, softwareScriptsRoot, signal, onActivity }) => (
  parsePipelineReceipt(await runProjectPipelineScript({
    projectRoot, softwareScriptsRoot, runtime: 'python', script: 'prepare_semantic_bridge.py',
    argumentsList: [], signal, onActivity, label: '跨集身份线索案件准备'
  }), '跨集身份线索案件准备脚本')
);

export const commitSemanticBridgeDecisionDefault = async ({
  projectRoot, softwareScriptsRoot, bridgeId, decision, signal, onActivity
}) => parsePipelineReceipt(await runProjectPipelineScript({
  projectRoot, softwareScriptsRoot, runtime: 'python', script: 'write_semantic_bridge_decision.py',
  argumentsList: [bridgeId], input: JSON.stringify(decision), signal, onActivity,
  label: `跨集身份线索案件 ${bridgeId} 回执写入`
}), '跨集身份线索回执脚本');

export const commitCoreferenceDecisionDefault = async ({
  projectRoot, softwareScriptsRoot, caseId, decision, signal, onActivity
}) => parsePipelineReceipt(await runProjectPipelineScript({
  projectRoot, softwareScriptsRoot, runtime: 'python', script: 'write_coreference_decision.py',
  argumentsList: [caseId], input: JSON.stringify(decision), signal, onActivity,
  label: `身份与视觉形态案件 ${caseId} 回执写入`
}), '身份与视觉形态消解回执脚本');

export const prepareResidualCasesDefault = async ({ projectRoot, softwareScriptsRoot, signal, onActivity }) => (
  parsePipelineReceipt(await runProjectPipelineScript({
    projectRoot, softwareScriptsRoot, runtime: 'python', script: 'prepare_residual_cases.py',
    argumentsList: [], signal, onActivity, label: '第二轮受影响案件准备'
  }), '第二轮受影响案件准备脚本')
);

export const commitResidualCoreferenceDecisionDefault = async ({
  projectRoot, softwareScriptsRoot, caseId, decision, signal, onActivity
}) => parsePipelineReceipt(await runProjectPipelineScript({
  projectRoot, softwareScriptsRoot, runtime: 'python', script: 'write_residual_coreference_decision.py',
  argumentsList: [caseId], input: JSON.stringify(decision), signal, onActivity,
  label: `第二轮身份与视觉形态案件 ${caseId} 回执写入`
}), '第二轮身份与视觉形态消解回执脚本');

export const finalizeCoreferenceDefault = async ({ projectRoot, softwareScriptsRoot, signal, onActivity }) => (
  parsePipelineReceipt(await runProjectPipelineScript({
    projectRoot, softwareScriptsRoot, runtime: 'python', script: 'finalize_asset_coreference.py',
    argumentsList: [], signal, onActivity, label: '正式资产累计发布'
  }), '正式资产累计发布脚本')
);

export const runVisualSpecScriptDefault = async ({ projectRoot, softwareScriptsRoot, command, payload = null, signal, onActivity }) => {
  const text = await runProjectPipelineScript({
    projectRoot, softwareScriptsRoot,
    runtime: 'python',
    script: 'asset_visual_specs.py',
    argumentsList: [command],
    input: payload === null ? null : JSON.stringify(payload),
    signal,
    onActivity,
    label: `资产视觉规格${command === 'commit' ? '回填' : command === 'next' ? '读取' : '初始化'}`,
    errorCode: 'VISUAL_SPECS_PIPELINE_FAILED'
  });
  const result = parseAgentJson(text, '资产视觉规格本地脚本');
  if (result?.ok !== true) throw workerError('VISUAL_SPECS_PIPELINE_FAILED', '资产视觉规格本地脚本未返回成功状态');
  return result;
};

// V3 owns a separate validation store while it is being benchmarked.  The
// bridge deliberately exposes only JSON receipts; no SDK worker gets direct
// filesystem write access to its state.
export const runAssetV3ScriptDefault = async ({
  projectRoot, softwareScriptsRoot, command, runId, identifier = null,
  payload = null, maxMembers = null, signal, onActivity
}) => {
  const argumentsList = [command, runId];
  if (identifier !== null) argumentsList.push(identifier);
  if (maxMembers !== null) argumentsList.push('--max-members', String(maxMembers));
  const text = await runProjectPipelineScript({
    projectRoot, softwareScriptsRoot, runtime: 'python', script: 'asset_v3_shadow.py',
    argumentsList, input: payload === null ? null : JSON.stringify(payload), signal, onActivity,
    label: `V3 资产流程 ${command}`,
    errorCode: 'ASSET_V3_PIPELINE_FAILED'
  });
  const receipt = parseAgentJson(text, 'V3 资产流程本地脚本');
  if (receipt?.ok !== true || (receipt.shadow !== true && receipt.mode !== 'shadow')) {
    throw workerError('ASSET_V3_PIPELINE_FAILED', 'V3 资产流程本地脚本未返回有效 shadow 回执');
  }
  return receipt;
};

export const runAssetEngineScriptDefault = async ({
  projectRoot,
  softwareScriptsRoot,
  command,
  stage = null,
  itemId = null,
  skillsRoot = null,
  payload = null,
  signal,
  onActivity
}) => {
  const argumentsList = [command];
  if (stage !== null) argumentsList.push(stage);
  if (itemId !== null) argumentsList.push(itemId);
  if (skillsRoot !== null) argumentsList.push('--skills-root', skillsRoot);
  const lockRetryDelays = [100, 250, 500, 1000, 2000];
  let text = null;
  for (let attempt = 0; attempt <= lockRetryDelays.length; attempt += 1) {
    try {
      text = await runProjectPipelineScript({
        projectRoot,
        softwareScriptsRoot,
        runtime: 'python',
        script: 'asset_engine.py',
        argumentsList,
        input: payload === null ? null : JSON.stringify(payload),
        signal,
        onActivity,
        label: `新资产引擎 ${command}${stage ? `/${stage}` : ''}`,
        errorCode: command === 'commit' ? 'INVALID_AGENT_RESULT' : 'ANALYSIS_PIPELINE_FAILED',
        maxOutputBytes: 16 * 1024 * 1024
      });
      break;
    } catch (error) {
      const detail = `${error?.message ?? ''}\n${error?.cause?.message ?? ''}`;
      const isTransientDuckDbLock = /IO Error: Cannot open file[\s\S]*(?:File is already open|另一个程序正在使用)/iu.test(detail);
      if (!isTransientDuckDbLock || attempt === lockRetryDelays.length || signal?.aborted) throw error;
      await new Promise((resolve) => setTimeout(resolve, lockRetryDelays[attempt]));
      onActivity?.();
    }
  }
  const receipt = parseAgentJson(text, `新资产引擎 ${command}`);
  if (receipt?.ok !== true) {
    throw workerError('ANALYSIS_PIPELINE_FAILED', `新资产引擎 ${command} 未返回成功状态`);
  }
  return receipt;
};

export const pageWorldRecordsDefault = async ({ projectRoot, softwareScriptsRoot, offset, signal, onActivity, onProgress }) => {
  if (!Number.isInteger(offset) || offset < 0) {
    throw new TypeError('世界观分页 offset 必须是非负整数');
  }
  const text = await runProjectPipelineScript({
    projectRoot, softwareScriptsRoot,
    runtime: 'python',
    script: 'page_world_records.py',
    argumentsList: [String(offset)],
    input: null,
    signal,
    onActivity,
    label: `世界观事实分页 ${offset}`,
    errorCode: 'WORLD_OVERVIEW_PIPELINE_FAILED'
  });
  const page = parseAgentJson(text, '世界观事实分页脚本');
  if (!page || !Array.isArray(page.records)) {
    throw workerError('WORLD_OVERVIEW_PIPELINE_FAILED', '世界观事实分页脚本未返回有效记录');
  }
  onProgress?.(`世界观事实分页已读取：${offset}`);
  return page;
};

export const commitWorldOverviewDefault = async ({ projectRoot, softwareScriptsRoot, content, signal, onActivity, onProgress }) => {
  const text = await runProjectPipelineScript({
    projectRoot, softwareScriptsRoot,
    runtime: 'python',
    script: 'finalize_world_overview.py',
    argumentsList: [],
    input: JSON.stringify({ content }),
    signal,
    onActivity,
    label: '世界观总览正式提交',
    errorCode: 'WORLD_OVERVIEW_PIPELINE_FAILED'
  });
  const receipt = parseAgentJson(text, '世界观总览正式脚本');
  if (receipt?.ok !== true) throw workerError('WORLD_OVERVIEW_PIPELINE_FAILED', '世界观总览正式脚本未返回成功状态');
  onProgress?.('世界观总览已完成正式校验');
  return receipt;
};
