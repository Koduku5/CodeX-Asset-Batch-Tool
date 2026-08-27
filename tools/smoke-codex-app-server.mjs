import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { createCodexAppServerManager } from '../src/server/codex-app-server-manager.mjs';

const projectRoot = resolve(import.meta.dirname, '..');
const harnessProject = join(
  projectRoot,
  'tests',
  'DesktopCodexDiscoveryHarness',
  'DesktopCodexDiscoveryHarness.csproj'
);
const MAX_HARNESS_OUTPUT = 64 * 1024;

const discoverManifest = () => new Promise((resolveManifest, rejectManifest) => {
  const child = spawn('dotnet', [
    'run', '--project', harnessProject, '--configuration', 'Release', '--', '--live'
  ], {
    cwd: projectRoot,
    env: {
      ...process.env,
      DOTNET_CLI_TELEMETRY_OPTOUT: '1',
      DOTNET_NOLOGO: '1'
    },
    windowsHide: true,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let stdout = '';
  let stderr = '';
  let oversized = false;
  const timer = setTimeout(() => child.kill(), 60_000);
  const append = (current, chunk) => {
    const next = current + chunk;
    if (Buffer.byteLength(next, 'utf8') > MAX_HARNESS_OUTPUT) oversized = true;
    return oversized ? current : next;
  };
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout = append(stdout, chunk); });
  child.stderr.on('data', (chunk) => { stderr = append(stderr, chunk); });
  child.once('error', rejectManifest);
  child.once('close', (code) => {
    clearTimeout(timer);
    if (oversized || code !== 0) {
      rejectManifest(new Error(`Desktop discovery smoke failed (${code ?? 'spawn-error'}): ${stderr.slice(-1000)}`));
      return;
    }
    try {
      const manifest = JSON.parse(stdout.trim());
      resolveManifest(Buffer.from(JSON.stringify(manifest), 'utf8').toString('base64'));
    } catch (error) {
      rejectManifest(new Error('Desktop discovery smoke returned invalid JSON', { cause: error }));
    }
  });
});

const softwareRoot = await mkdtemp(join(tmpdir(), 'ka-codex-app-server-smoke-'));
let manager = null;
try {
  const manifestBase64 = await discoverManifest();
  manager = createCodexAppServerManager({
    softwareRoot,
    candidateManifestBase64: manifestBase64,
    environment: process.env
  });
  const status = await manager.start();
  const summary = {
    version: status.version,
    state: status.state,
    authorization: status.authorization,
    cliVersion: status.cli?.version ?? null,
    capabilities: status.capabilities,
    blockingCode: status.blockingCode,
    hasRuntimeGeneration: status.runtimeGeneration !== null
  };
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  if (process.argv.includes('--require-ready') && status.state !== 'ready') process.exitCode = 2;
} finally {
  await manager?.close();
  await rm(softwareRoot, { recursive: true, force: true });
}
