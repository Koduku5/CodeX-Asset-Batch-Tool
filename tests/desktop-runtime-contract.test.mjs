import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";


const pathsSource = await readFile(
  new URL("../desktop/PromptStudio.Desktop/DesktopPaths.cs", import.meta.url),
  "utf8",
);
const programSource = await readFile(
  new URL("../desktop/PromptStudio.Desktop/Program.cs", import.meta.url),
  "utf8",
);
const sidecarSource = await readFile(
  new URL("../desktop/PromptStudio.Desktop/DesktopSidecar.cs", import.meta.url),
  "utf8",
);


test("installed desktop layout fails closed when any packaged runtime member is missing", () => {
  assert.match(pathsSource, /File\.Exists\(packagedRuntimeManifest\)/u);
  assert.match(pathsSource, /Directory\.Exists\(packagedRuntimeRoot\)/u);
  assert.match(pathsSource, /File\.Exists\(releaseManifest\)/u);
  assert.doesNotMatch(pathsSource, /usesPackagedRuntime\s*=.*installedSidecarEntry/su);

  const packagedBranch = pathsSource.slice(
    pathsSource.indexOf("if (usesPackagedRuntime)"),
    pathsSource.indexOf("else", pathsSource.indexOf("if (usesPackagedRuntime)")),
  );
  assert.match(packagedBranch, /VerifyPackagedRuntimeManifest\(\)/u);
  assert.match(packagedBranch, /if \(!File\.Exists\(packagedNodeExecutable\)\)/u);
  assert.match(packagedBranch, /throw new FileNotFoundException/u);
  assert.doesNotMatch(packagedBranch, /FindNodeExecutable\(\)/u);
  assert.doesNotMatch(packagedBranch, /KA_PROMPT_STUDIO_NODE/u);
});

test("installed desktop layout cannot mix release UI with developer engine or sidecar", () => {
  const packagedDetection = pathsSource.indexOf("var usesPackagedRuntime =");
  const engineResolution = pathsSource.indexOf("var engineRoot =");
  assert.ok(packagedDetection >= 0 && packagedDetection < engineResolution);
  assert.match(
    pathsSource,
    /var engineRoot = usesPackagedRuntime\s*\? Path\.Combine\(AppContext\.BaseDirectory, "sidecar", EngineDirectoryName\)\s*:\s*ResolveOptionalDirectory\("KA_PROMPT_STUDIO_ENGINE_ROOT"\)/u,
  );
  assert.match(
    pathsSource,
    /var sidecarEntry = usesPackagedRuntime\s*\? Path\.Combine\(AppContext\.BaseDirectory, "sidecar", "src", "server", "desktop-entry\.mjs"\)\s*:\s*ResolveOptionalFile\("KA_PROMPT_STUDIO_SIDECAR"\)/u,
  );
  assert.match(
    pathsSource,
    /usesPackagedRuntime\s*\? Path\.TrimEndingDirectorySeparator\(Path\.GetFullPath\(AppContext\.BaseDirectory\)\)\s*:\s*FindApplicationRoot\(engineRoot\)/u,
  );
});

test("source desktop uses the validated workspace venv before the Codex cache", () => {
  assert.match(
    pathsSource,
    /FindPythonExecutable\(requirePackagedRuntime:\s*false,\s*softwareRoot\)/u,
  );
  const workspaceVenv = pathsSource.indexOf(
    'Path.Combine(softwareRoot, ".venv", "Scripts", "python.exe")',
  );
  const codexRuntime = pathsSource.indexOf('"codex-primary-runtime"');
  assert.notEqual(workspaceVenv, -1);
  assert.ok(workspaceVenv < codexRuntime);
});

test("desktop host derives and injects one trusted LocalAppData root for managed Codex state", () => {
  assert.match(
    sidecarSource,
    /Environment\.GetFolderPath\([\s\S]*Environment\.SpecialFolder\.LocalApplicationData/u,
  );
  assert.match(
    sidecarSource,
    /Path\.Combine\(localApplicationData, "KA Asset Batch"\)/u,
  );
  assert.match(
    sidecarSource,
    /start\.Environment\["KA_DESKTOP_APP_STATE_ROOT"\] = applicationStateRoot/u,
  );
  assert.doesNotMatch(sidecarSource, /start\.Environment\["LOCALAPPDATA"\]\s*=/u);
});

test("desktop host enforces one process with an exception-safe stable session mutex", () => {
  assert.match(programSource, /Local\\KA\.PromptStudio\.Desktop\.SingleInstance\.v1/u);
  assert.doesNotMatch(programSource, /Global\\KA\.PromptStudio/u);
  assert.match(programSource, /new Mutex\([\s\S]*initiallyOwned:\s*true[\s\S]*createdNew:\s*out var createdNew/u);
  assert.match(programSource, /if \(!createdNew\)[\s\S]*return;/u);
  assert.match(programSource, /try[\s\S]*application\.Run\(new MainWindow\(\)\);[\s\S]*finally[\s\S]*singleInstance\.ReleaseMutex\(\)/u);
});
