import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { desktopTransport } from '../desktop/transport/desktop-commands.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => readFile(path.join(root, file), 'utf8');

async function makeBridge() {
  const source = await read('desktop/PromptStudio.Desktop/MainWindow.BridgeScript.cs');
  const script = /DesktopBridgeScript = """\s*([\s\S]*?)\s*""";/u.exec(source)?.[1];
  assert.ok(script, 'injected script exists');
  const posted = [];
  const timers = new Map();
  const events = [];
  let receive;
  let nextTimer = 0;
  const window = {
    chrome: { webview: {
      addEventListener: (name, callback) => { assert.equal(name, 'message'); receive = callback; },
      postMessage: (message) => posted.push(message)
    } },
    dispatchEvent: (event) => events.push(event)
  };
  vm.runInNewContext(script, {
    window,
    CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options.detail; } },
    setTimeout: (callback, ms) => { timers.set(++nextTimer, { callback, ms }); return nextTimer; },
    clearTimeout: (id) => timers.delete(id)
  });
  return { window, posted, timers, events, receive: (data) => receive({ data }) };
}

test('named transport methods match native dispatch and renderer declarations', async () => {
  const [native, types] = await Promise.all([
    read('desktop/PromptStudio.Desktop/DesktopRpcBridge.CommandDispatch.g.cs'),
    read('src/ui/types/desktop-bridge.d.ts')
  ]);
  const transport = await makeBridge();
  const methods = Object.keys(transport.window.kaDesktopBridge);
  const nativeDispatch = native.split('private async Task<object> DispatchCommandAsync')[1];
  assert.ok(nativeDispatch);
  const nativeMethods = [...nativeDispatch.matchAll(/^\s+"([a-z]\w+)" => /gmu)].map((match) => match[1]);
  const typedMethods = [...types.matchAll(/^  ([a-z]\w+)\?: \(/gmu)].map((match) => match[1]);
  assert.deepEqual([...methods].sort(), nativeMethods.sort());
  assert.deepEqual([...methods].sort(), typedMethods.sort());
  assert.deepEqual([...methods].sort(), desktopTransport.commands.map((command) => command.name).sort());
  assert.equal(methods.length, 16);
  assert.ok(Object.isFrozen(transport.window.kaDesktopBridge));

  const specialTimeouts = {
    loadApiCatalog: 60000, selectApiDirectory: 300000, exportGallery: 1800000,
    startApiBatch: 60000, refreshCodexRuntime: 70000, checkForUpdate: 30000,
    downloadUpdate: 7200000, installUpdate: 600000, saveJsonFile: 300000
  };
  const noInput = new Set(['openCodexDesktop', 'refreshCodexRuntime', 'checkForUpdate', 'downloadUpdate', 'installUpdate']);
  for (const method of methods) {
    const input = { marker: method };
    const result = transport.window.kaDesktopBridge[method](input);
    const sent = transport.posted.at(-1);
    assert.equal(sent.jsonrpc, '2.0');
    assert.equal(sent.method, method);
    assert.deepEqual(JSON.parse(JSON.stringify(sent.params)), noInput.has(method) ? {} : input);
    assert.equal([...transport.timers.values()][0].ms, specialTimeouts[method] ?? 15000);
    transport.receive({ jsonrpc: '2.0', id: sent.id, result: { accepted: true } });
    assert.deepEqual(JSON.parse(JSON.stringify(await result)), { ok: true, data: { accepted: true } });
    assert.equal(transport.timers.size, 0);
  }
});

test('desktop transport generated artifacts are current', () => {
  const result = spawnSync(process.execPath, ['tools/generate-desktop-command-contract.mjs', '--check'], {
    cwd: root, encoding: 'utf8', windowsHide: true
  });
  assert.equal(result.status, 0, result.stderr);
});

test('native desktop transport enforces its message guards through an in-memory adapter', { timeout: 120_000 }, () => {
  const result = spawnSync('dotnet', [
    'run', '--project', 'tests/DesktopCommandTransportHarness/DesktopCommandTransportHarness.csproj',
    '--configuration', 'Release'
  ], { cwd: root, encoding: 'utf8', windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /DESKTOP_COMMAND_TRANSPORT_BEHAVIOR_OK/u);
});

test('native errors, timeouts and progress keep their transport behavior', async () => {
  const transport = await makeBridge();
  const failed = transport.window.kaDesktopBridge.checkForUpdate();
  transport.receive({ jsonrpc: '2.0', id: transport.posted.at(-1).id, error: { code: -32603, message: '失败' } });
  assert.deepEqual(JSON.parse(JSON.stringify(await failed)), {
    ok: false, error: { code: 'DESKTOP_BRIDGE_ERROR', message: '失败' }
  });
  const expired = transport.window.kaDesktopBridge.downloadUpdate();
  [...transport.timers.values()][0].callback();
  assert.equal((await expired).error.message, '桌面操作超时');
  transport.receive({ jsonrpc: '2.0', method: 'updateDownloadProgress', params: { percent: 42 } });
  assert.equal(transport.events[0].type, 'ka-desktop-update-progress');
  assert.equal(transport.events[0].detail.percent, 42);
});
