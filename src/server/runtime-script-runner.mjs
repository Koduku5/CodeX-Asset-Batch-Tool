import { spawn } from 'node:child_process';
import { projectExecutionChildEnvironment } from '../../engine/scripts/lib/pipeline_runtime.mjs';
import { DEFAULT_SOFTWARE_SCRIPTS_ROOT, resolveSoftwareScriptFile } from './software-runtime-layout.mjs';
import { sanitizeAgentText, workerError } from './runtime-errors.mjs';

const MAX_PIPELINE_COMMAND_OUTPUT_BYTES = 64 * 1024;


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

