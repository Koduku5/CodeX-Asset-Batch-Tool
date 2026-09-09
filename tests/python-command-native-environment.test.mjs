import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const launcher = fileURLToPath(new URL("../engine/scripts/commands/python.ps1", import.meta.url));

test("Windows Python command transports native input, output and exit status with an incomplete PATHEXT", {
  skip: process.platform !== "win32",
}, async (t) => {
  const folder = mkdtempSync(path.join(tmpdir(), "ka-native-env-"));
  const probe = path.join(folder, "native-probe.cjs");
  writeFileSync(probe, `const fs = require('node:fs');
process.stdout.write(JSON.stringify({ input: fs.readFileSync(0, 'utf8'), extensions: process.env.PATHEXT }));
process.exitCode = 37;
`);
  try {
    for (const extensions of ["", ".BAT;.CMD;.KA_CUSTOM", ".com;.exe;.KA_CUSTOM"]) {
      await t.test(extensions || "empty PATHEXT", () => {
        const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "PATHEXT"));
        const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", launcher, probe], {
          env: { ...env, PATHEXT: extensions, KA_PYTHON_RUNTIME: process.execPath },
          input: "林舟与陈禾\n",
          encoding: "utf8",
          timeout: 20_000,
          windowsHide: true,
        });
        assert.ifError(result.error);
        assert.equal(result.status, 37, result.stderr || result.stdout);
        const output = JSON.parse(result.stdout);
        assert.equal(output.input, "林舟与陈禾\n");
        const actual = output.extensions.toUpperCase().split(";");
        assert.ok(actual.includes(".COM") && actual.includes(".EXE"));
        if (extensions.includes(".KA_CUSTOM")) assert.ok(actual.includes(".KA_CUSTOM"));
      });
    }
  } finally {
    assert.ok(path.resolve(folder).startsWith(path.resolve(tmpdir()) + path.sep));
    rmSync(folder, { recursive: true, force: true });
  }
});
