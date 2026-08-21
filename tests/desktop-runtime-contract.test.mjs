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

test("desktop host enforces one process with an exception-safe stable session mutex", () => {
  assert.match(programSource, /Local\\KA\.PromptStudio\.Desktop\.SingleInstance\.v1/u);
  assert.doesNotMatch(programSource, /Global\\KA\.PromptStudio/u);
  assert.match(programSource, /new Mutex\([\s\S]*initiallyOwned:\s*true[\s\S]*createdNew:\s*out var createdNew/u);
  assert.match(programSource, /if \(!createdNew\)[\s\S]*return;/u);
  assert.match(programSource, /try[\s\S]*application\.Run\(new MainWindow\(\)\);[\s\S]*finally[\s\S]*singleInstance\.ReleaseMutex\(\)/u);
});
