import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relativePath) => readFile(path.join(root, relativePath), 'utf8');

test('update source is explicit, Gitea-release shaped, and packaged with the app', async () => {
  const [configText, releaseBuild, installerBuild, desktopProject] = await Promise.all([
    read('packaging/update-config.json'),
    read('packaging/build-release.ps1'),
    read('packaging/build-installer.ps1'),
    read('desktop/PromptStudio.Desktop/PromptStudio.Desktop.csproj')
  ]);
  const config = JSON.parse(configText);

  assert.deepEqual(config, {
    schemaVersion: 2,
    enabled: true,
    provider: 'gitea',
    baseUrl: 'https://git.dopamine.video',
    owner: 'vault',
    repository: 'koduku5'
  });
  assert.match(releaseBuild, /Copy-Item[^\n]+\$updateConfigSource[^\n]+update-config\.json/u);
  assert.match(releaseBuild, /Release builds must keep update checking enabled\./u);
  assert.match(releaseBuild, /Release update source must be \$expectedUpdateBaseUrl\/\$expectedUpdateOwner\/\$expectedUpdateRepository\./u);
  assert.match(releaseBuild, /'-p:AssemblyVersion=\$desktopBinaryVersion'|"-p:AssemblyVersion=\$desktopBinaryVersion"/u);
  assert.match(releaseBuild, /'-p:FileVersion=\$desktopBinaryVersion'|"-p:FileVersion=\$desktopBinaryVersion"/u);
  assert.match(installerBuild, /WriteAllText\([\s\S]*updateManifestPath[\s\S]*UTF8Encoding\]::new\(\$false\)/u);
  assert.match(desktopProject, /packaging\\update-config\.json[\s\S]*<Link>update-config\.json<\/Link>[\s\S]*CopyToOutputDirectory>Always/u);
});

test('monitor page checks only from the user-operated Codex SDK status card', async () => {
  const [control, statusBar, app] = await Promise.all([
    read('src/ui/features/workbench/software-update-control.tsx'),
    read('src/ui/features/workbench/workbench-status-bar.tsx'),
    read('src/ui/features/workbench/workbench-app.tsx')
  ]);

  assert.match(statusBar, /export function CodexStatusCard[\s\S]*<SoftwareUpdateControl notify=\{notify\} \/>[\s\S]*重新检测 Codex SDK/u);
  const workbenchStatusBar = statusBar.slice(
    statusBar.indexOf('export function WorkbenchStatusBar'),
    statusBar.indexOf('export function CodexStatusCard')
  );
  assert.doesNotMatch(workbenchStatusBar, /<SoftwareUpdateControl/u);
  assert.match(app, /<CodexStatusCard[\s\S]{0,400}notify=\{notify\}/u);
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

test('runtime incompatibility directs the user to the Codex SDK status card updater', async () => {
  const [activity, taskController, nativeInstall] = await Promise.all([
    read('src/ui/features/workbench/workbench-task-activity.tsx'),
    read('src/ui/features/workbench/use-workbench-tasks.ts'),
    read('desktop/PromptStudio.Desktop/MainWindow.Updates.cs')
  ]);

  assert.match(activity, /requiresApplicationUpdate[\s\S]*Codex SDK 授权状态卡点击“检查更新”/u);
  assert.match(activity, /requiresApplicationUpdate[\s\S]*请先更新应用/u);
  assert.match(taskController, /taskRequiresApplicationUpdate\(current\)[\s\S]*Codex SDK 授权状态卡点击“检查更新”/u);
  assert.match(nativeInstall, /MessageBox\.Show[\s\S]*是否继续/u);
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
    read('desktop/PromptStudio.Desktop/ReleaseUpdater.cs'),
    read('desktop/PromptStudio.Desktop/ReleaseUpdater.Gitea.cs'),
    read('desktop/PromptStudio.Desktop/ReleaseUpdater.Download.cs'),
    read('desktop/PromptStudio.Desktop/ReleaseUpdater.Storage.cs'),
    read('desktop/PromptStudio.Desktop/DesktopUpdateCoordinator.cs'),
    read('packaging/installer.iss')
  ]);

  assert.match(core, /only CheckAsync and DownloadAsync perform network I\/O/u);
  assert.match(core, /public ReleaseUpdater\(\)[\s\S]{0,300}clearStaleCacheOnConstruction:\s*true/u);
  assert.match(core, /if \(clearStaleCacheOnConstruction\) ClearStaleUpdateCacheBestEffort\(\)/u);
  assert.match(release, /AllowAutoRedirect = false/u);
  assert.match(release, /UseProxy = true,[\s\S]{0,80}Proxy = null/u);
  assert.match(release, /api\/v1\/repos\/[\s\S]{0,200}\/releases\/latest/u);
  assert.match(release, /FetchLatestReleaseAsync/u);
  assert.match(release, /ParseGiteaRelease/u);
  assert.match(release, /browser_download_url/u);
  assert.match(release, /RequireApiString\(assetElement, "uuid", 36\)/u);
  assert.match(release, /Uri\.UnescapeDataString\(segments\[0\]\) == "attachments"/u);
  assert.match(release, /not publicly readable or has no stable Release/u);
  assert.match(release, /ParseUpdateManifest/u);
  assert.match(release, /0xEF, 0xBB, 0xBF/u);
  assert.doesNotMatch(release, /github\.com|Authorization|access_token/iu);
  assert.match(release, /Release tag must use exact vX\.Y\.Z syntax/u);
  assert.match(core, /KA-Asset-Batch-Setup-/u);
  assert.match(core, /SHA256SUMS\.txt/u);
  assert.match(download, /outside the configured Gitea instance/u);
  assert.match(download, /partialPath = installerPath \+ "\.partial"/u);
  assert.match(download, /FileMode\.Create/u);
  assert.match(download, /CryptographicOperations\.FixedTimeEquals/u);
  assert.match(download, /Convert\.FromHexString\(update\.ExpectedSha256\)/u);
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
