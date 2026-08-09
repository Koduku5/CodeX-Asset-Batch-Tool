import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('desktop updater handles trusted and rejected HTTP fixtures', { timeout: 60_000 }, async () => {
  const project = path.join(root, 'tests', 'DesktopUpdateHarness', 'DesktopUpdateHarness.csproj');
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
  assert.match(result.stdout, /DESKTOP_UPDATER_BEHAVIOR_OK/u);
});
