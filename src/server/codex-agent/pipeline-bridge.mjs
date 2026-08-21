import { spawn } from 'node:child_process';

import { projectExecutionChildEnvironment } from '../../../engine/scripts/lib/pipeline_runtime.mjs';
import {
  DEFAULT_SOFTWARE_SCRIPTS_ROOT,
  resolveSoftwareScriptFile
} from '../software-runtime-layout.mjs';
import {
  isResidentAssetEngineReceipt,
  markResidentAssetEngineReceipt,
  runResidentAssetEngineCommand
} from './asset-engine-resolver-client.mjs';
import { assetEnginePolicy } from './asset-engine-version.mjs';
import { parseAgentJson } from './result-validation.mjs';
import { parseSerializedReceiptError } from './receipt-error-contract.mjs';
import { sanitizeAgentText, workerError } from './worker-errors.mjs';

const MAX_PIPELINE_COMMAND_OUTPUT_BYTES = 64 * 1024;
export { isResidentAssetEngineReceipt, markResidentAssetEngineReceipt };

const runControlledProcess = ({
  executable, argumentsList, cwd, input = null, signal, onActivity,
  environmentOverrides = null,
  maxOutputBytes = MAX_PIPELINE_COMMAND_OUTPUT_BYTES
}) => new Promise((resolve, reject) => {
  let stdout = Buffer.alloc(0);
  let stderr = Buffer.alloc(0);
  let settled = false;
  const child = spawn(executable, argumentsList, {
    cwd,
    env: {
      ...projectExecutionChildEnvironment(process.env),
      ...(environmentOverrides ?? {})
    },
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
  environmentOverrides = null,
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
      environmentOverrides,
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

const runAssetEngineOneShot = async ({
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
      const receiptError = parseSerializedReceiptError(
        error?.cause?.message ?? error?.message
      );
      if (receiptError) {
        error.receiptError = receiptError;
        throw error;
      }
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

export const createAssetEngineScriptRunner = ({
  runResident = runResidentAssetEngineCommand,
  runOneShot = runAssetEngineOneShot
} = {}) => {
  if (typeof runResident !== 'function' || typeof runOneShot !== 'function') {
    throw new TypeError('asset engine bridge dependencies must be functions');
  }
  return async (options) => {
    const {
      projectRoot,
      command,
      stage = null,
      signal,
      onActivity
    } = options;
    const policy = assetEnginePolicy(options.assetEngineVersion);
    // Publication mode is a coordinator policy, not caller-controlled data.
    // This prevents a formal V4 run from accidentally becoming shadow (or a
    // shadow run from losing its no-publication instruction).
    const effectiveOptions = {
      ...options,
      assetEngineVersion: policy.version,
      ...(command === 'publish'
        ? { payload: policy.shadow ? { mode: 'shadow' } : null }
        : {})
    };

    if (!policy.resident) {
      // The one-shot coordinator commits synchronously, so its stage
      // barrier and lifecycle operations have no resident process to manage.
      if (command === 'barrier' || command === 'cancel' || command === 'shutdown') {
        onActivity?.();
        return {
          ok: true,
          stage,
          barrier: command === 'barrier',
          cancelled: command === 'cancel',
          shutdown: command === 'shutdown'
        };
      }
      return runOneShot(effectiveOptions);
    }

    let resident;
    try {
      resident = await runResident(effectiveOptions);
    } catch (error) {
      if (signal?.aborted && command !== 'cancel' && command !== 'shutdown') {
        throw signal.reason ?? error;
      }
      const detail = sanitizeAgentText(error?.message, projectRoot)
        .replace(/\s+/gu, ' ')
        .slice(0, 240);
      const wrapped = workerError(
        command === 'commit' ? 'INVALID_AGENT_RESULT' : 'ANALYSIS_PIPELINE_FAILED',
        `新资产引擎 ${command}${stage ? `/${stage}` : ''}失败${detail ? `：${detail}` : ''}`,
        error
      );
      if (error?.code === 'INVALID_AGENT_RECEIPT' && error?.details) {
        wrapped.receiptError = error.details;
      }
      throw wrapped;
    } finally {
      onActivity?.();
    }
    if (!resident.handled) {
      throw workerError(
        'ANALYSIS_PIPELINE_FAILED',
        `资产引擎 ${policy.version} 要求常驻 Resolver，禁止回退到 one-shot`
      );
    }
    if (resident.receipt?.ok !== true) {
      throw workerError(
        command === 'commit' ? 'INVALID_AGENT_RESULT' : 'ANALYSIS_PIPELINE_FAILED',
        `新资产引擎 ${command} 未返回成功状态`
      );
    }
    return resident.receipt;
  };
};

export const runAssetEngineScriptDefault = createAssetEngineScriptRunner();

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
