import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function read(relativePath) {
  return readFile(path.join(root, relativePath), 'utf8');
}

test('desktop Codex discovery safely validates candidates and emits the bounded v1 handoff', { timeout: 90_000 }, async () => {
  const project = path.join(
    root,
    'tests',
    'DesktopCodexDiscoveryHarness',
    'DesktopCodexDiscoveryHarness.csproj'
  );
  const result = await new Promise((resolve, reject) => {
    const child = spawn('dotnet', ['run', '--project', project, '--configuration', 'Release'], {
      cwd: root,
      env: {
        ...process.env,
        DOTNET_CLI_TELEMETRY_OPTOUT: '1',
        DOTNET_NOLOGO: '1'
      },
      windowsHide: true
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, stdout, stderr }));
  });

  assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /DESKTOP_CODEX_DISCOVERY_BEHAVIOR_OK/u);
});

test('WPF injects only the bounded discovery manifest and treats HTTP ready independently', async () => {
  const [
    contract, discovery, processEvidence, refreshContract, sidecar, sidecarRefresh,
    bridge, bridgeRefresh, bridgeScript, mainWindow, mainWindowDiscovery, job
  ] = await Promise.all([
    read('desktop/PromptStudio.Desktop/CodexDesktopCliDiscovery.Contracts.cs'),
    read('desktop/PromptStudio.Desktop/CodexDesktopCliDiscovery.cs'),
    read('desktop/PromptStudio.Desktop/CodexDesktopProcessEvidence.cs'),
    read('desktop/PromptStudio.Desktop/CodexRuntimeRefreshContract.cs'),
    read('desktop/PromptStudio.Desktop/DesktopSidecar.cs'),
    read('desktop/PromptStudio.Desktop/DesktopSidecar.CodexRuntime.cs'),
    read('desktop/PromptStudio.Desktop/DesktopRpcBridge.cs'),
    read('desktop/PromptStudio.Desktop/DesktopRpcBridge.CodexRuntime.cs'),
    read('desktop/PromptStudio.Desktop/MainWindow.BridgeScript.cs'),
    read('desktop/PromptStudio.Desktop/MainWindow.cs'),
    read('desktop/PromptStudio.Desktop/MainWindow.CodexDiscovery.cs'),
    read('desktop/PromptStudio.Desktop/WindowsJobObject.cs')
  ]);

  assert.match(contract, /ManifestVersion = 1/u);
  assert.match(contract, /MaximumCandidates = 16/u);
  assert.match(contract, /EnvironmentVariableName = "KA_CODEX_DESKTOP_DISCOVERY_B64"/u);
  assert.match(contract, /"running-desktop"/u);
  assert.match(contract, /"hash-directory"/u);
  assert.match(contract, /"top-level"/u);
  assert.match(discovery, /SpecialFolder\.LocalApplicationData[\s\S]*"OpenAI", "Codex", "bin"/u);
  assert.match(discovery, /Task\.Run\(\(\) => DiscoverFromWindowsAsync/u);
  assert.match(discovery, /HashDirectoryPattern[\s\S]*\{16\}/u);
  assert.match(discovery, /ReadBoundedStreamAsync[\s\S]*StandardOutput\.BaseStream[\s\S]*StandardError\.BaseStream/u);
  assert.match(discovery, /ComputeSha256Async[\s\S]*ReadVersionAsync[\s\S]*ComputeSha256Async/u);
  assert.match(discovery, /CodexVersionProbeHost\.InvocationArgument[\s\S]*VersionProbeEnvironmentKeys[\s\S]*start\.Environment\.Clear\(\)[\s\S]*start\.Environment\["CODEX_HOME"\] = probeHome/u);
  assert.match(discovery, /WindowsJobObject\.TryAttach\(process\)[\s\S]*StandardInput\.WriteLineAsync[\s\S]*probeJob\?\.Dispose\(\)/u);
  assert.match(processEvidence, /MaximumParentDepth[\s\S]*FindProvenRunningCliPaths/u);
  assert.match(sidecar, /start\.Environment\[CodexDesktopCliDiscoveryContract\.EnvironmentVariableName\]/u);
  assert.match(sidecar, /start\.Environment\["CODEX_HOME"\] = codexDiscovery\.CodexHome/u);
  assert.match(refreshContract, /manifestBase64 = manifest\.ToEnvironmentPayload\(\)/u);
  assert.match(sidecarRefresh, /CreateNativeRequest\(HttpMethod\.Post, CodexRuntimeRefreshContract\.Route\)/u);
  assert.match(bridge, /"refreshCodexRuntime" => await RefreshCodexRuntimeAsync/u);
  assert.match(bridgeRefresh, /CodexDesktopCliDiscovery\.DiscoverAsync[\s\S]*RefreshCodexRuntimeAsync/u);
  assert.match(bridgeScript, /refreshCodexRuntime: \(\) => call\('refreshCodexRuntime', \{\}, 70000\)/u);
  assert.doesNotMatch(bridgeRefresh, /candidate\.Path|Sha256|manifestBase64/u);
  assert.match(mainWindow, /StartSidecarAsync/u);
  assert.match(mainWindowDiscovery, /CodexDesktopCliDiscovery\.DiscoverAsync[\s\S]*DesktopSidecar\.StartAsync/u);
  assert.match(sidecar, /ReadLineAsync\(\)[\s\S]*ka-prompt-studio-ready[\s\S]*VerifyHealthAsync/u);
  assert.match(sidecar, /DesktopSidecar\? sidecar = null[\s\S]*if \(sidecar is not null\)[\s\S]*sidecar\.Dispose\(\)/u);
  assert.doesNotMatch(sidecar, /app-server|initialize|modelProvider\/capabilities\/read/iu);
  assert.match(job, /WindowsJobAttachmentResult[\s\S]*NativeErrorCode/u);
  assert.match(sidecar, /attachment\.Stage[\s\S]*attachment\.NativeErrorCode/u);
  assert.match(sidecar, /KA_DESKTOP_JOB_ACTIVATION[\s\S]*WindowsJobObject\.TryAttach\(process\)[\s\S]*StandardInput\.WriteLineAsync/u);
});
