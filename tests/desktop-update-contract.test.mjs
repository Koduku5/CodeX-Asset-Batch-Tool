import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relativePath) => readFile(path.join(root, relativePath), 'utf8');

test('update source is explicit, public-release shaped, and packaged with the app', async () => {
  const [configText, releaseBuild] = await Promise.all([
    read('packaging/update-config.json'),
    read('packaging/build-release.ps1')
  ]);
  const config = JSON.parse(configText);

  assert.deepEqual(config, {
    schemaVersion: 1,
    enabled: true,
    owner: 'Koduku5',
    repository: 'KA-Asset-Batch-Releases'
  });
  assert.match(releaseBuild, /Copy-Item[^\n]+\$updateConfigSource[^\n]+update-config\.json/u);
  assert.match(releaseBuild, /'-p:AssemblyVersion=\$desktopBinaryVersion'|"-p:AssemblyVersion=\$desktopBinaryVersion"/u);
  assert.match(releaseBuild, /'-p:FileVersion=\$desktopBinaryVersion'|"-p:FileVersion=\$desktopBinaryVersion"/u);
});

test('monitor page checks only from the user-operated status bar control', async () => {
  const [control, statusBar, app] = await Promise.all([
    read('src/ui/features/workbench/software-update-control.tsx'),
    read('src/ui/features/workbench/workbench-status-bar.tsx'),
    read('src/ui/features/workbench/workbench-app.tsx')
  ]);

  assert.match(statusBar, /<SoftwareUpdateControl notify=\{notify\} \/>[\s\S]*toggleMotion/u);
  assert.match(app, /<WorkbenchStatusBar[\s\S]{0,400}notify=\{notify\}/u);
  assert.match(control, /const check = async \(\) =>[\s\S]*bridge\.checkForUpdate\?\.\(\)/u);
  assert.match(control, /onClick=\{\(\) => void action\(\)\}/u);
  assert.equal((control.match(/React\.useEffect\(/gu) ?? []).length, 1);
  const effectStart = control.indexOf('React.useEffect(');
  const effectEnd = control.indexOf('  }, [])', effectStart);
  assert.ok(effectStart >= 0 && effectEnd > effectStart);
  const effect = control.slice(effectStart, effectEnd);
  assert.match(effect, /ka-desktop-update-progress/u);
  assert.doesNotMatch(effect, /checkForUpdate|downloadUpdate|installUpdate/u);
  assert.doesNotMatch(control, /setTimeout\([^)]*check|setInterval\([^)]*check/u);
});

test('renderer can request fixed updater actions but cannot choose an executable or URL', async () => {
  const [bridge, bridgeContracts, bridgeUpdates, bridgeScript, bridgeTypes, control] = await Promise.all([
    read('desktop/PromptStudio.Desktop/DesktopRpcBridge.cs'),
    read('desktop/PromptStudio.Desktop/DesktopRpcBridge.Contracts.cs'),
    read('desktop/PromptStudio.Desktop/DesktopRpcBridge.Updates.cs'),
    read('desktop/PromptStudio.Desktop/MainWindow.BridgeScript.cs'),
    read('src/ui/types/desktop-bridge.d.ts'),
    read('src/ui/features/workbench/software-update-control.tsx')
  ]);

  for (const method of ['checkForUpdate', 'downloadUpdate', 'installUpdate']) {
    assert.match(bridge, new RegExp(`"${method}"`, 'u'));
    assert.match(bridgeScript, new RegExp(`${method}: \\(\\) => call\\('${method}', \\{\\}`, 'u'));
    assert.match(bridgeTypes, new RegExp(`${method}\\?: \\(\\) =>`, 'u'));
  }
  assert.match(bridgeUpdates, /RequireEmptyUpdateParameters/u);
  assert.match(bridgeUpdates, /updateDownloadProgress/u);
  assert.match(bridgeContracts, /Interlocked\.Exchange\(ref _disposed, 1\)/u);
  assert.match(bridgeContracts, /Volatile\.Read\(ref _disposed\)[\s\S]*PostWebMessageAsJson/u);
  assert.doesNotMatch(control, /installerPath|downloadUrl|browser_download_url|sha256\s*:/iu);
});

test('native updater pins release shape, streams to a partial file, and rechecks before execution', async () => {
  const [core, release, download, storage, coordinator, installer] = await Promise.all([
    read('desktop/PromptStudio.Desktop/GitHubReleaseUpdater.cs'),
    read('desktop/PromptStudio.Desktop/GitHubReleaseUpdater.Release.cs'),
    read('desktop/PromptStudio.Desktop/GitHubReleaseUpdater.Download.cs'),
    read('desktop/PromptStudio.Desktop/GitHubReleaseUpdater.Storage.cs'),
    read('desktop/PromptStudio.Desktop/DesktopUpdateCoordinator.cs'),
    read('packaging/installer.iss')
  ]);

  assert.match(core, /only CheckAsync and DownloadAsync perform network I\/O/u);
  assert.match(core, /public GitHubReleaseUpdater\(\)[\s\S]{0,300}clearStaleCacheOnConstruction:\s*true/u);
  assert.match(core, /if \(clearStaleCacheOnConstruction\) ClearStaleUpdateCacheBestEffort\(\)/u);
  assert.match(release, /AllowAutoRedirect = false/u);
  assert.match(release, /X-GitHub-Api-Version", "2026-03-10/u);
  assert.match(release, /Release tag must use exact vX\.Y\.Z syntax/u);
  assert.match(core, /KA-Asset-Batch-Setup-/u);
  assert.match(core, /SHA256SUMS\.txt/u);
  assert.match(download, /release-assets\.githubusercontent\.com/u);
  assert.match(download, /partialPath = installerPath \+ "\.partial"/u);
  assert.match(download, /FileMode\.Create/u);
  assert.match(download, /CryptographicOperations\.FixedTimeEquals/u);
  assert.match(storage, /SearchOption\.TopDirectoryOnly/u);
  assert.match(storage, /FileAttributes\.ReparsePoint/u);
  assert.match(storage, /IsUpdaterCacheFileName/u);
  assert.match(storage, /EnsureRegularCacheEntry\(directory, expectDirectory:\s*true\)/u);
  assert.match(storage, /EnsureRegularCacheEntry\(resolved, expectDirectory:\s*false\)/u);
  assert.match(storage, /ClearStaleUpdateCacheBestEffort[\s\S]{0,300}catch/u);
  assert.doesNotMatch(storage, /SearchOption\.AllDirectories/u);
  assert.match(coordinator, /SHA256\.HashDataAsync/u);
  assert.match(coordinator, /FileAttributes\.ReparsePoint/u);
  assert.match(coordinator, /SemaphoreSlim _operationGate = new\(1, 1\)/u);
  assert.equal((coordinator.match(/TryEnterOperationAsync\(cancellationToken\)/gu) ?? []).length, 3);
  assert.equal((coordinator.match(/_operationGate\.Release\(\)/gu) ?? []).length, 3);
  assert.match(coordinator, /if \(_installStarting\)[\s\S]{0,400}started: false/u);
  assert.match(coordinator, /ProcessStartInfo[\s\S]*"\/VERYSILENT"[\s\S]*"\/KAUPDATE=1"[\s\S]*"\/RESTARTAPP=1"/u);
  assert.match(installer, /ShouldRestartAfterSilentUpdate[\s\S]*WizardSilent/u);
});
