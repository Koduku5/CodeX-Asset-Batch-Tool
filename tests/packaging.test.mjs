import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveReleaseVersion as resolveVersionThroughNode } from '../tools/check-version-consistency.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relativePath) => readFile(path.join(root, relativePath), 'utf8');

const resolveReleaseVersion = (sourceRoot, requestedVersion = '') => new Promise((resolve, reject) => {
  const script = [
    `. '${path.join(root, 'packaging', 'release-version.ps1').replaceAll("'", "''")}'`,
    `Resolve-ReleaseVersion -SourceRoot '${sourceRoot.replaceAll("'", "''")}' -RequestedVersion '${requestedVersion}'`,
  ].join('; ');
  const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script], {
    cwd: root,
    windowsHide: true,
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

test('release version contract requires root, sidecar and desktop versions to match', async (context) => {
  const fixture = await mkdtemp(path.join(os.tmpdir(), 'ka-release-version-'));
  context.after(() => rm(fixture, { recursive: true, force: true }));
  await mkdir(path.join(fixture, 'packaging', 'sidecar'), { recursive: true });
  await mkdir(path.join(fixture, 'desktop', 'PromptStudio.Desktop'), { recursive: true });
  const fixtureFiles = {
    'package.json': '{"version":"2.3.4","dependencies":{"@openai/codex-sdk":"0.149.0"}}\n',
    'package-lock.json': '{"version":"2.3.4","packages":{"":{"version":"2.3.4"}}}\n',
    'packaging/sidecar/package.json': '{"version":"2.3.4","dependencies":{"@openai/codex-sdk":"0.149.0"}}\n',
    'packaging/sidecar/package-lock.json': '{"version":"2.3.4","packages":{"":{"version":"2.3.4","dependencies":{"@openai/codex-sdk":"0.149.0"}}}}\n',
    'desktop/PromptStudio.Desktop/PromptStudio.Desktop.csproj': '<Project><PropertyGroup><Version>2.3.4</Version><AssemblyVersion>2.3.4.0</AssemblyVersion><FileVersion>2.3.4.0</FileVersion></PropertyGroup></Project>\n',
    'packaging/installer.iss': '#define MyAppVersion "2.3.4"\n',
    'README.md': '# Fixture\n\n\u5f53\u524d\u7248\u672c\uff1a`2.3.4`\u3002\n',
  };
  const writeFixture = async () => Promise.all(Object.entries(fixtureFiles).map(([relativePath, content]) => (
    writeFile(path.join(fixture, relativePath), content, 'utf8')
  )));
  await writeFixture();

  const matching = await resolveReleaseVersion(fixture);
  assert.equal(matching.code, 0, matching.stderr);
  assert.equal(matching.stdout.trim(), '2.3.4');

  assert.equal(await resolveVersionThroughNode({ sourceRoot: fixture, requestedVersion: '2.3.4' }), '2.3.4');

  await writeFile(path.join(fixture, 'packaging', 'sidecar', 'package.json'), '{"version":"2.3.5","dependencies":{"@openai/codex-sdk":"0.149.0"}}\n', 'utf8');
  const mismatch = await resolveReleaseVersion(fixture);
  assert.notEqual(mismatch.code, 0);
  assert.match(`${mismatch.stdout}\n${mismatch.stderr}`, /sidecar package\.json=2\.3\.5/u);

  await writeFixture();
  await writeFile(path.join(fixture, 'packaging', 'sidecar', 'package.json'), '{"version":"2.3.4","dependencies":{"@openai/codex-sdk":"0.148.0"}}\n', 'utf8');
  const runtimeMismatch = await resolveReleaseVersion(fixture);
  assert.notEqual(runtimeMismatch.code, 0);
  assert.match(`${runtimeMismatch.stdout}\n${runtimeMismatch.stderr}`, /Codex SDK version mismatch/u);

  await writeFixture();
  await writeFile(path.join(fixture, 'packaging', 'sidecar', 'package-lock.json'), '{"version":"2.3.3","packages":{"":{"version":"2.3.3","dependencies":{"@openai/codex-sdk":"0.149.0"}}}}\n', 'utf8');
  const lockMismatch = await resolveReleaseVersion(fixture);
  assert.notEqual(lockMismatch.code, 0);
  assert.match(`${lockMismatch.stdout}\n${lockMismatch.stderr}`, /Sidecar lockfile version mismatch/u);

  await writeFixture();
  await writeFile(path.join(fixture, 'package-lock.json'), '{"version":"2.3.5","packages":{"":{"version":"2.3.4"}}}\n', 'utf8');
  const rootLockMismatch = await resolveReleaseVersion(fixture);
  assert.notEqual(rootLockMismatch.code, 0);
  assert.match(`${rootLockMismatch.stdout}\n${rootLockMismatch.stderr}`, /Root lockfile version mismatch/u);

  await writeFixture();
  await writeFile(path.join(fixture, 'packaging', 'installer.iss'), '#define MyAppVersion "2.3.5"\n', 'utf8');
  await assert.rejects(resolveVersionThroughNode({ sourceRoot: fixture }), /installer\.iss=2\.3\.5/u);

  await writeFixture();
  const requestedMismatch = await resolveReleaseVersion(fixture, '2.3.5');
  assert.notEqual(requestedMismatch.code, 0);
  assert.match(`${requestedMismatch.stdout}\n${requestedMismatch.stderr}`, /Requested release version 2\.3\.5/u);
});

test('release build is self-contained and installs only production dependencies', async () => {
  const release = await read('packaging/build-release.ps1');
  const rootPackage = JSON.parse(await read('package.json'));
  const sidecar = JSON.parse(await read('packaging/sidecar/package.json'));
  const runtimeContract = JSON.parse(await read('packaging/runtime-contract.json'));

  assert.equal(
    sidecar.dependencies['@openai/codex-sdk'],
    rootPackage.dependencies['@openai/codex-sdk'],
    'release Sidecar must bundle the same Codex SDK version verified by the source tree'
  );
  assert.match(release, /'publish',[\s\S]*'--self-contained', 'true'/u);
  assert.match(release, /\$npmCiArgs = @\('ci', '--omit=dev'/u);
  assert.match(release, /\$dotnetRestoreArgs = @\([\s\S]*'restore',[\s\S]*'-r', 'win-x64',[\s\S]*'--ignore-failed-sources'/u);
  assert.match(release, /\$dotnetPublishArgs \+= @\('--no-restore', '-p:NuGetAudit=false'\)/u);
  assert.match(release, /\$npmCiArgs \+= '--offline'/u);
  assert.match(release, /runtime\\node/u);
  assert.match(release, /runtime\\python\\python\.exe/u);
  assert.match(release, /runtime\\node\\node_modules\\@oai\\artifact-tool\\package\.json/u);
  assert.match(release, /Get-ChildItem -LiteralPath \$nodeSourceRoot -Force[\s\S]*\$_.Name -ine 'node_modules'/u);
  assert.match(release, /Packaged Node modules root must not contain a duplicate top-level node_modules directory/u);
  assert.match(release, /KA_RELEASE_NODE_RUNTIME_ROOT/u);
  assert.match(release, /KA_RELEASE_PYTHON_RUNTIME_ROOT/u);
  assert.match(release, /KA_RELEASE_NODE_MODULES_ROOT/u);
  assert.match(release, /Join-Path \$nodeRuntimeInputRoot 'bin'/u);
  assert.match(release, /accepted locations: node\.exe or bin\\\\node\.exe/u);
  assert.match(release, /require\.resolve\(process\.argv\[1\],[\s\S]*'@oai\/artifact-tool'/u);
  assert.match(release, /'@oai\/artifact-tool' \$nodeRoot/u);
  assert.match(release, /\$requiredPythonPackages = @\(\$runtimeContract\.requirements\.pythonPackages/u);
  assert.equal((release.match(/check-python-environment\.py'\) --production-only/gu) ?? []).length, 2);
  assert.match(release, /Bundled Python packages do not match the production-only runtime contract/u);
  assert.deepEqual(runtimeContract.requirements.pythonPackages, [
    'python-docx==1.2.0', 'Pillow==12.3.0', 'openpyxl==3.1.5'
  ]);
  assert.match(release, /runtime-manifest\.json/u);
  assert.match(release, /Release builds require a clean Git working tree/u);
  assert.match(release, /Release source changed during the build; the staged Payload has been discarded/u);
  assert.match(release, /\.release-staging-/u);
  assert.match(release, /\.release-previous-/u);
  assert.match(
    release,
    /\$finalReleaseParent = Split-Path -Parent \$finalReleaseRoot[\s\S]*New-Item -ItemType Directory -Path \$finalReleaseParent -Force[\s\S]*\[System\.IO\.Directory\]::Move\(\$releaseRoot, \$finalReleaseRoot\)/u
  );
  assert.match(release, /\[System\.IO\.Directory\]::Move\(\$finalReleaseRoot, \$previousReleaseRoot\)/u);
  assert.doesNotMatch(release, /Move-Item -LiteralPath \$(?:finalReleaseRoot|releaseRoot|previousReleaseRoot)/u);
  assert.match(release, /source = \[ordered\]@\{[\s\S]*revision = \$sourceRevision[\s\S]*dirty = \$sourceDirty/u);
  assert.ok(
    release.indexOf("tools\\check-python-environment.py") < release.indexOf("$releaseRoot = Join-Path $artifactsRoot ('.release-staging-"),
    'runtime inputs must be verified before a staging release is created'
  );
  assert.doesNotMatch(release, /Get-Command node\.exe/u);
  assert.match(release, /release-manifest\.json/u);
  assert.match(release, /update-config\.json/u);
  assert.match(release, /-p:AssemblyVersion=\$desktopBinaryVersion/u);
  assert.match(release, /-p:FileVersion=\$desktopBinaryVersion/u);
  assert.match(release, /Release directory is missing required file/u);
  assert.match(release, /@openai\\codex\\bin\\codex\.js/u);
  assert.match(release, /@openai\\codex-win32-x64\\vendor\\x86_64-pc-windows-msvc\\bin\\codex\.exe/u);
  for (const requiredGalleryPath of [
    'sidecar\\src\\server\\gallery-service.mjs',
    'sidecar\\src\\server\\gallery-revision-supervisor.mjs',
    'sidecar\\src\\server\\gallery\\blob-store.mjs',
    'sidecar\\src\\server\\gallery\\index-cache.mjs',
    'sidecar\\src\\server\\gallery\\list-contracts.mjs',
    'sidecar\\src\\server\\gallery\\thumbnail-store.mjs',
    'sidecar\\src\\server\\imagegen-app-server-attempt.mjs',
    'sidecar\\src\\server\\imagegen-production-lane-ports.mjs',
    'sidecar\\engine\\scripts\\lib\\api_batch\\gallery_receipt.py',
    'sidecar\\engine\\scripts\\lib\\image-revision\\blob-store.mjs',
  ]) assert.ok(release.includes(`'${requiredGalleryPath}'`), `missing gallery release anchor: ${requiredGalleryPath}`);
  for (const requiredSchedulerEntry of [
    'sidecar\\engine\\scripts\\lib\\image-job\\pooled-worker.mjs',
    'sidecar\\engine\\scripts\\lib\\image-job\\pooled-worker-settlement.mjs',
    'sidecar\\engine\\scripts\\lib\\image-revision\\pooled-worker.mjs',
    'sidecar\\engine\\scripts\\pipeline\\imagegen_worker.mjs',
    'sidecar\\engine\\scripts\\pipeline\\record_imagegen_prompt_evidence.mjs',
  ]) assert.ok(release.includes(`'${requiredSchedulerEntry}'`), `missing scheduler release anchor: ${requiredSchedulerEntry}`);
  for (const forbiddenLegacyEntry of [
    'sidecar\\engine\\scripts\\pipeline\\get_next_image_job.mjs',
    'sidecar\\engine\\scripts\\pipeline\\update_image_progress.mjs',
    'sidecar\\engine\\scripts\\pipeline\\get_next_image_revision_job.mjs',
    'sidecar\\engine\\scripts\\pipeline\\update_image_revision_progress.mjs'
  ]) assert.ok(release.includes(`'${forbiddenLegacyEntry}'`), `missing forbidden legacy entry: ${forbiddenLegacyEntry}`);
  assert.match(
    release,
    /Release directory contains a legacy claim entrypoint that bypasses the global scheduler/u
  );
  assert.match(release, /await import\(process\.argv\[1\]\)[\s\S]*'\.\/src\/server\/server-services\.mjs'/u);
  assert.match(release, /ast\.parse\(open\(sys\.argv\[1\],encoding=sys\.argv\[2\]\)\.read\(\)\)/u);
  assert.match(release, /generateThumbnailWithPillow/u);
  assert.match(release, /Packaged gallery thumbnail runtime smoke failed/u);
  assert.match(release, /\$analysisAssetDirectories = @\([\s\S]*Get-ChildItem -LiteralPath \(Join-Path \$sourceRoot 'engine\\assets'\)/u);
  assert.match(release, /\$requiredFiles \+= \$analysisAssetFiles/u);
  assert.doesNotMatch(release, /sidecar\\engine\\assets\\剧本资产分析\\剧情重要性\.md/u);
  assert.ok(release.includes('sidecar\\src\\server\\software-workspace\\screenplay-prompts-initialization.mjs'));
  assert.doesNotMatch(release, /ka-imagegen-orchestrator|ka-episode-asset-analysis|ka-world-overview-synthesis|ka-asset-visual-specs/u);
  assert.doesNotMatch(release, /builtin-imagegen/u);
  assert.match(release, /Get-ChildItem -LiteralPath \$releaseRoot -Recurse -File -Force/u);
  assert.doesNotMatch(release, /x\.revision!==\d+/u);
  assert.match(release, /\$files\.Count -lt 100/u);
  assert.match(release, /Where-Object \{ \$_\.Extension -in/u);
  assert.doesNotMatch(release, /-Include \*\.pdb,\*\.xml/u);
  assert.deepEqual(Object.keys(sidecar.dependencies), ['@openai/codex-sdk', 'ajv']);
  assert.equal(sidecar.devDependencies, undefined);
});

test('Python probes isolate the Python 3.12 runtime from the working directory', async () => {
  const [release, environmentCheck, thumbnailStore] = await Promise.all([
    read('packaging/build-release.ps1'),
    read('engine/scripts/commands/check_environment.ps1'),
    read('src/server/gallery/thumbnail-store.mjs')
  ]);

  assert.equal(release.includes(' -P '), false);
  assert.equal(environmentCheck.includes("'-P'"), false);
  assert.equal(thumbnailStore.includes("'-P'"), false);
  assert.equal((release.match(/check-python-environment\.py'\) --production-only/gu) ?? []).length, 2);
  assert.match(environmentCheck, /function New-SafePythonProbeArguments[\s\S]*'-I', '-c'[\s\S]*site\.addsitedir\(site\.getusersitepackages\(\)\)/u);
  assert.equal((environmentCheck.match(/New-SafePythonProbeArguments -Program/g) ?? []).length, 4);
  assert.match(environmentCheck, /Python 3\.12 or later is required/u);

  assert.match(environmentCheck, /\$pillowRequirement = 'Pillow==12\.3\.0'[\s\S]*assert PIL\.__version__ == '\$pillowVersionRequired'/u);
  assert.match(thumbnailStore, /safePythonProbeArguments[\s\S]*'-I', '-c'[\s\S]*site\.addsitedir\(site\.getusersitepackages\(\)\)/u);
});

test('desktop packaging excludes test surfaces and nonce-era claim entrypoints', async () => {
  const project = await read('desktop/PromptStudio.Desktop/PromptStudio.Desktop.csproj');

  for (const excluded of [
    String.raw`engine\**\tests\**`,
    String.raw`engine\scripts\pipeline\get_next_image_job.mjs`,
    String.raw`engine\scripts\pipeline\update_image_progress.mjs`,
    String.raw`engine\scripts\pipeline\get_next_image_revision_job.mjs`,
    String.raw`engine\scripts\pipeline\update_image_revision_progress.mjs`
  ]) assert.ok(project.includes(excluded), `missing packaged-engine exclusion: ${excluded}`);
});

test('Pillow requirement parsing preserves the exact version on Windows PowerShell', async () => {
  const environmentCheck = await read('engine/scripts/commands/check_environment.ps1');

  assert.match(environmentCheck, /\$pillowVersionRequired = \(\$pillowRequirement -split '==', 2\)\[1\]/u);
  assert.equal(environmentCheck.includes(".Split('==', 2)"), false);
});

test('installer uses a stable identity, supports upgrade, and preserves workspace by default', async () => {
  const installer = await read('packaging/installer.iss');

  assert.match(installer, /AppId=\{\{8A203E5B-7C41-4BA3-A3D9-E69B3109429E\}/u);
  assert.match(installer, /CloseApplications=yes/u);
  assert.match(installer, /ShouldRestartAfterSilentUpdate/u);
  assert.match(installer, /\{param:KAUPDATE\|0\}/u);
  assert.match(installer, /\{param:RESTARTAPP\|0\}/u);
  assert.match(installer, /MicrosoftEdgeWebview2Setup\.exe/u);
  assert.match(installer, /DirExists\(WorkspacePath\)[\s\S]*MB_YESNO/u);
  assert.match(installer, /LocalStatePath := ExpandConstant\('\{app\}\\\.local'\)/u);
  assert.match(installer, /DirExists\(WorkspacePath\) or DirExists\(LocalStatePath\)/u);
  assert.match(installer, /DelTree\(WorkspacePath, True, True, True\)[\s\S]*DelTree\(LocalStatePath, True, True, True\)/u);
  assert.match(installer, /WebView 用户数据/u);
  assert.match(installer, /MB_YESNO or MB_DEFBUTTON2/u);
  assert.match(installer, /not UninstallSilent/u);
  const uninstallDelete = installer.match(/\[UninstallDelete\]([\s\S]*?)(?=\r?\n\[[A-Za-z]+\]|$)/u)?.[1] ?? '';
  assert.match(uninstallDelete, /Type:\s*files;\s*Name:\s*"\{localappdata\}\\KA Asset Batch\\updates\\KA-Asset-Batch-Setup-\*\.exe"/u);
  assert.match(uninstallDelete, /Type:\s*files;\s*Name:\s*"\{localappdata\}\\KA Asset Batch\\updates\\KA-Asset-Batch-Setup-\*\.exe\.partial"/u);
  assert.match(uninstallDelete, /Type:\s*dirifempty;\s*Name:\s*"\{localappdata\}\\KA Asset Batch\\updates"/u);
  assert.doesNotMatch(uninstallDelete, /filesandordirs/iu);
  assert.doesNotMatch(uninstallDelete, /workspace|\\\.local/iu);
  assert.doesNotMatch(installer, /Source:.*workspace/iu);
});

test('installer rebuilds the program payload during upgrade without deleting user data or its uninstaller', async () => {
  const installer = await read('packaging/installer.iss');
  const installDelete = installer.match(/\[InstallDelete\]([\s\S]*?)(?=\r?\n\[[A-Za-z]+\]|$)/u)?.[1] ?? '';
  const targets = [...installDelete.matchAll(/Name:\s*"([^"]+)"/gu)].map((match) => match[1]);

  assert.deepEqual(targets, [
    '{app}\\sidecar',
    '{app}\\runtime',
    '{app}\\runtimes',
    '{app}\\zh-Hans',
    '{app}\\*.dll',
    '{app}\\KA.PromptStudio.exe',
    '{app}\\createdump.exe',
    '{app}\\KA.PromptStudio.deps.json',
    '{app}\\KA.PromptStudio.runtimeconfig.json',
    '{app}\\release-manifest.json',
    '{app}\\update-config.json',
    '{app}\\README.md'
  ]);
  assert.doesNotMatch(targets.join('\n'), /workspace|\\\.local/iu);
  assert.doesNotMatch(targets.join('\n'), /unins/iu);
  assert.equal(targets.includes('{app}\\*'), false);
  assert.equal(targets.includes('{app}\\*.exe'), false);
  for (const ownedDirectory of ['sidecar', 'runtime', 'runtimes', 'zh-Hans']) {
    assert.ok(targets.includes(`{app}\\${ownedDirectory}`), `missing clean-up target: ${ownedDirectory}`);
  }

  const normalizedTargets = targets.map((target) => target.slice('{app}\\'.length));
  const isDeletedByUpgrade = (relativePath) => normalizedTargets.some((target) => {
    if (target === '*.dll') return /^[^\\]+\.dll$/iu.test(relativePath);
    if (!target.includes('*')) {
      return relativePath.toLocaleLowerCase('en-US') === target.toLocaleLowerCase('en-US')
        || relativePath.toLocaleLowerCase('en-US').startsWith(`${target.toLocaleLowerCase('en-US')}\\`);
    }
    return false;
  });
  const previousProgramPayload = [
    'sidecar\\src\\server\\retired-module.mjs',
    'runtime\\node\\node.exe',
    'runtimes\\win-x64\\native\\WebView2Loader.dll',
    'zh-Hans\\KA.PromptStudio.resources.dll',
    'retired-root-assembly.dll',
    'KA.PromptStudio.exe',
    'createdump.exe',
    'KA.PromptStudio.deps.json',
    'KA.PromptStudio.runtimeconfig.json',
    'release-manifest.json',
    'update-config.json',
    'README.md'
  ];
  for (const relativePath of previousProgramPayload) {
    assert.equal(isDeletedByUpgrade(relativePath), true, `1.1.5 program residue would survive: ${relativePath}`);
  }
  for (const preservedPath of [
    'workspace\\projects\\001\\.ka\\project.json',
    '.local\\desktop\\prompt-preset-state.v1.json',
    'unins000.exe',
    'unins000.dat'
  ]) {
    assert.equal(isDeletedByUpgrade(preservedPath), false, `upgrade must preserve: ${preservedPath}`);
  }
});

test('installer build verifies prerequisites and emits a checksum', async () => {
  const build = await read('packaging/build-installer.ps1');

  assert.match(build, /Get-AuthenticodeSignature/u);
  assert.match(build, /SignerCertificate\.Subject -notmatch 'Microsoft'/u);
  assert.match(build, /SHA256SUMS\.txt/u);
  assert.match(build, /update-manifest\.json/u);
  assert.match(build, /-OutputRoot \$releaseRoot -NodeRuntimeRoot \$NodeRuntimeRoot -PythonRuntimeRoot \$PythonRuntimeRoot -NodeModulesRoot \$NodeModulesRoot/u);
  assert.match(build, /\[string\]\$ReleaseRoot/u);
  assert.match(build, /Installer Release directory must stay under \$artifactsRoot/u);
  assert.match(build, /Installer builds cannot use -AllowDirty/u);
  assert.match(build, /\$allowedInstallerOutputs = @\([\s\S]*\$installer\.Name,[\s\S]*'SHA256SUMS\.txt',[\s\S]*'update-manifest\.json'/u);
  assert.match(build, /Where-Object \{ \$_\.Name -notin \$allowedInstallerOutputs \}[\s\S]*Remove-Item -LiteralPath \$_\.FullName -Recurse -Force/u);
  assert.match(build, /Installer output directory contains stale or unexpected artifacts/u);
  assert.ok(
    build.indexOf('$allowedInstallerOutputs = @(') > build.indexOf('[System.IO.File]::WriteAllText('),
    'stale installer outputs must be removed only after the new installer metadata is committed'
  );
  assert.doesNotMatch(build, /-Offline:\$Offline -AllowDirty:\$AllowDirty/u);
  assert.match(build, /if \(-not \$UseExistingRelease\) \{[\s\S]*build-release\.ps1/u);
  assert.match(build, /Assert-ReleasePayload -ReleaseRoot \$releaseRoot -ExpectedVersion \$Version -SourceRoot \$sourceRoot -RequireCleanSourceMatch/u);
  assert.ok(
    build.indexOf('Assert-ReleasePayload -ReleaseRoot $releaseRoot') < build.indexOf('& $iscc'),
    'installer must verify the exact Release Payload before Inno Setup consumes it'
  );
  assert.ok(
    build.indexOf('Assert-ReleasePayload -ReleaseRoot $releaseRoot') > build.indexOf('if (-not $UseExistingRelease)'),
    'existing Payload mode must still pass the shared source and file fingerprint gate'
  );
});

test('packaged debug launches the exact installer payload with isolated state', async () => {
  const [launcher, verifier, rootPackage] = await Promise.all([
    read('packaging/run-packaged-debug.ps1'),
    read('packaging/verify-release.ps1'),
    read('package.json').then(JSON.parse)
  ]);

  assert.equal(
    rootPackage.scripts['debug:packaged'],
    'powershell -NoProfile -ExecutionPolicy Bypass -File ./packaging/run-packaged-debug.ps1'
  );
  assert.match(launcher, /Assert-ReleasePayload -ReleaseRoot \$ReleaseRoot -SourceRoot \$sourceRoot -RequireCleanSourceMatch/u);
  assert.match(launcher, /KA_PROMPT_STUDIO_DATA_ROOT/u);
  assert.match(launcher, /debug-data\\packaged/u);
  assert.match(launcher, /KA_PROMPT_STUDIO_DEVTOOLS/u);
  assert.match(launcher, /& \$executable/u);
  assert.match(launcher, /artifactsRoot 'release\\KA-Asset-Batch'/u);
  assert.doesNotMatch(launcher, /build-release\.ps1|dotnet|npm\.cmd/u);
  assert.match(verifier, /Get-FileHash -LiteralPath \$filePath -Algorithm SHA256/u);
  assert.match(verifier, /Release Payload contains files? outside the manifest/u);
  assert.match(verifier, /release-manifest\.json/u);
  assert.match(verifier, /Current source is dirty/u);
  assert.match(verifier, /does not match Release Payload revision/u);
});

test('desktop release injects and wrappers prioritize the explicit runtime contract', async () => {
  const [contractText, paths, sidecar, desktopEntry, nodeWrapper, pythonWrapper, buildRelease] = await Promise.all([
    read('packaging/runtime-contract.json'),
    read('desktop/PromptStudio.Desktop/DesktopPaths.cs'),
    read('desktop/PromptStudio.Desktop/DesktopSidecar.cs'),
    read('src/server/desktop-entry.mjs'),
    read('engine/scripts/commands/node.ps1'),
    read('engine/scripts/commands/python.ps1'),
    read('packaging/build-release.ps1')
  ]);
  const contract = JSON.parse(contractText);

  assert.deepEqual(contract.environment, {
    nodeExecutable: 'KA_NODE_RUNTIME',
    pythonExecutable: 'KA_PYTHON_RUNTIME',
    nodeModulesRoot: 'KA_NODE_MODULES'
  });
  assert.deepEqual(contract.buildEnvironment, {
    nodeRuntimeRoot: 'KA_RELEASE_NODE_RUNTIME_ROOT',
    pythonRuntimeRoot: 'KA_RELEASE_PYTHON_RUNTIME_ROOT',
    nodeModulesRoot: 'KA_RELEASE_NODE_MODULES_ROOT'
  });
  assert.equal(contract.layout.pythonExecutable, 'runtime/python/python.exe');
  assert.equal(contract.layout.nodeModulesRoot, 'runtime/node/node_modules');
  assert.match(paths, /VerifyPackagedRuntimeManifest/u);
  assert.match(paths, /runtime["), ]+python["), ]+python\.exe/u);
  assert.ok(paths.indexOf('if (usesPackagedRuntime)') < paths.indexOf('ResolveOptionalFile("KA_PROMPT_STUDIO_NODE")'));
  assert.match(sidecar, /start\.Environment\["KA_NODE_RUNTIME"\] = paths\.NodeExecutable/u);
  assert.match(sidecar, /start\.Environment\["KA_PYTHON_RUNTIME"\] = paths\.PythonExecutable/u);
  assert.match(sidecar, /start\.Environment\["KA_NODE_MODULES"\] = paths\.NodeModulesRoot/u);
  assert.match(sidecar, /start\.Environment\["KA_DESKTOP_LOG_PATH"\]/u);
  assert.match(desktopEntry, /createDiagnosticLogger\(\{ filePath: diagnosticLogPath \}\)/u);
  for (const variable of ['KA_NODE_RUNTIME', 'KA_PYTHON_RUNTIME', 'KA_NODE_MODULES']) {
    assert.match(desktopEntry, new RegExp(variable, 'u'));
  }
  assert.ok(nodeWrapper.indexOf('$env:KA_NODE_RUNTIME') < nodeWrapper.indexOf('$env:USERPROFILE'));
  assert.ok(pythonWrapper.indexOf('$env:KA_PYTHON_RUNTIME') < pythonWrapper.indexOf('$env:USERPROFILE'));
  assert.match(nodeWrapper, /KA_NODE_MODULES must point to an absolute node_modules directory containing @oai\/artifact-tool/u);
  assert.match(buildRelease, /Packaged external asset registration runtime smoke failed/u);
  assert.match(buildRelease, /Remove-Item Env:CODEX_NODE_MODULES/u);
});
