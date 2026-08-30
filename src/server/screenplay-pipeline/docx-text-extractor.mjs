import { spawn } from 'node:child_process';

import {
  DEFAULT_SOFTWARE_SCRIPTS_ROOT,
  resolveSoftwareScriptFile
} from '../software-runtime-layout.mjs';
import { ScreenplayPipelineError } from './contracts.mjs';

const MAX_EXTRACTOR_OUTPUT_BYTES = 64 * 1024 * 1024;

const extractionProcess = ({ executable, argumentsList, buffer }) => new Promise((resolve, reject) => {
  const child = spawn(executable, argumentsList, {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe']
  });
  const stdout = [];
  const stderr = [];
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let settled = false;
  const failOnce = (error) => {
    if (settled) return;
    settled = true;
    reject(error);
  };
  child.stdout.on('data', (chunk) => {
    stdoutBytes += chunk.byteLength;
    if (stdoutBytes > MAX_EXTRACTOR_OUTPUT_BYTES) {
      child.kill();
      failOnce(new Error('DOCX extractor output exceeds its safety limit'));
      return;
    }
    stdout.push(Buffer.from(chunk));
  });
  child.stderr.on('data', (chunk) => {
    if (stderrBytes >= 16 * 1024) return;
    stderrBytes += chunk.byteLength;
    stderr.push(Buffer.from(chunk));
  });
  child.once('error', failOnce);
  child.once('close', (code, signal) => {
    if (settled) return;
    settled = true;
    if (code === 0 && !signal) {
      resolve(Buffer.concat(stdout).toString('utf8'));
      return;
    }
    const detail = Buffer.concat(stderr).toString('utf8').replace(/\s+/gu, ' ').trim().slice(0, 400);
    reject(new Error(`DOCX extractor exited with ${signal ? `signal ${signal}` : `code ${code ?? 1}`}${detail ? `: ${detail}` : ''}`));
  });
  child.stdin.on('error', () => {});
  child.stdin.end(buffer);
});

export const extractScreenplayDocxText = async ({
  filename,
  buffer,
  softwareScriptsRoot = DEFAULT_SOFTWARE_SCRIPTS_ROOT
}) => {
  if (!(buffer instanceof Uint8Array)) throw new TypeError('DOCX buffer must be bytes');
  const scriptPath = await resolveSoftwareScriptFile(
    softwareScriptsRoot,
    ['pipeline', 'extract_screenplay_docx.py']
  );
  const executable = process.platform === 'win32' ? 'powershell.exe' : (process.env.KA_PYTHON_RUNTIME ?? 'python3');
  const argumentsList = process.platform === 'win32'
    ? [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
      await resolveSoftwareScriptFile(softwareScriptsRoot, ['commands', 'python.ps1']),
      scriptPath
    ]
    : [scriptPath];
  let output;
  try {
    output = await extractionProcess({ executable, argumentsList, buffer: Buffer.from(buffer) });
  } catch (error) {
    throw new ScreenplayPipelineError(
      'SCREENPLAY_DOCX_INVALID',
      `无法读取 Word 剧本“${filename}”的正文`,
      error
    );
  }
  let result;
  try {
    result = JSON.parse(output);
  } catch (error) {
    throw new ScreenplayPipelineError(
      'SCREENPLAY_DOCX_INVALID',
      `Word 剧本“${filename}”正文提取结果无法解析`,
      error
    );
  }
  if (result && typeof result === 'object' && !Array.isArray(result)
    && Object.keys(result).join('\0') === 'bodyTooLarge' && result.bodyTooLarge === true) {
    throw new ScreenplayPipelineError(
      'SCREENPLAY_BODY_TOO_LARGE',
      '规范化剧本正文总量不能超过 5242880 字节'
    );
  }
  if (!result || typeof result !== 'object' || Array.isArray(result)
    || Object.keys(result).join('\0') !== 'text' || typeof result.text !== 'string') {
    throw new ScreenplayPipelineError(
      'SCREENPLAY_DOCX_INVALID',
      `Word 剧本“${filename}”正文提取结果无效`
    );
  }
  return result.text;
};
