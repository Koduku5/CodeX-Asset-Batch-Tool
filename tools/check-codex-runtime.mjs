import { spawn } from 'node:child_process';

import {
  CodexLocalRuntimeError,
  environmentWithBundledCodex,
  resolveBundledCodexRuntime
} from '../src/server/codex-local-runtime.mjs';

const MAX_OUTPUT = 4096;

const runCli = (runtime, args) => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [runtime.cliEntry, ...args], {
    env: environmentWithBundledCodex(process.env, runtime),
    shell: false,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let output = '';
  const append = (chunk) => {
    if (output.length >= MAX_OUTPUT) return;
    output += String(chunk ?? '').slice(0, MAX_OUTPUT - output.length);
  };
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', append);
  child.stderr.on('data', append);
  child.once('error', reject);
  child.once('close', (exitCode) => resolve({ exitCode, output: output.trim() }));
});

try {
  const runtime = resolveBundledCodexRuntime();
  const version = await runCli(runtime, ['--version']);
  if (version.exitCode !== 0) {
    throw new CodexLocalRuntimeError(
      'CODEX_BUNDLED_RUNTIME_START_FAILED',
      version.output || '项目内置 Codex CLI 版本检查失败'
    );
  }
  const authorization = await runCli(runtime, ['login', 'status']);
  if (authorization.exitCode !== 0 || !/(?:^|\n)\s*logged in\b/iu.test(authorization.output)) {
    throw new CodexLocalRuntimeError(
      'CODEX_AUTH_UNAVAILABLE',
      authorization.output || 'Codex 尚未登录'
    );
  }
  process.stdout.write([
    'CODEX_RUNTIME_SOURCE=bundled-npm',
    `CODEX_RUNTIME_TARGET=${runtime.targetTriple}`,
    `CODEX_CLI_VERSION=${version.output}`,
    'CODEX_AUTH=connected'
  ].join('\n') + '\n');
} catch (error) {
  const code = error instanceof CodexLocalRuntimeError
    ? error.code
    : error?.code === 'EACCES'
      ? 'CODEX_BUNDLED_RUNTIME_ACCESS_DENIED'
      : 'CODEX_BUNDLED_RUNTIME_CHECK_FAILED';
  const message = String(error?.message || '项目内置 Codex 运行时检查失败')
    .replace(/[\r\n]+/gu, ' ')
    .slice(0, 512);
  process.stderr.write(`${code}: ${message}\n`);
  process.exitCode = 1;
}
