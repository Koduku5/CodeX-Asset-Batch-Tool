import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relativePath) => readFile(path.join(root, relativePath), 'utf8');

test('desktop ImageGen dispatch is isolated from the RPC bridge and confirms a real Codex submission', async () => {
  const dispatcher = await read('desktop/PromptStudio.Desktop/CodexDesktopTaskDispatcher.cs');
  const bridge = await read('desktop/PromptStudio.Desktop/DesktopRpcBridge.cs');
  const contracts = await read('desktop/PromptStudio.Desktop/DesktopRpcBridge.Contracts.cs');

  assert.match(bridge, /CodexDesktopTaskDispatcher\.DispatchAsync\(handoffText\)/u);
  assert.match(bridge, /sessionDispatched = dispatch\.SessionDispatched/u);
  assert.match(bridge, /dispatchMode = dispatch\.DispatchMode/u);
  assert.doesNotMatch(bridge, /Process\.Start|System\.Windows\.Automation|codex:\/\//u);
  assert.doesNotMatch(contracts, /Process\.Start|System\.Windows\.Automation/u);

  assert.match(dispatcher, /codex:\/\/threads\/new\?prompt=\{Uri\.EscapeDataString\(handoffText\)\}/u);
  assert.match(dispatcher, /string\.Equals\(value, handoffText, StringComparison\.Ordinal\)/u);
  assert.match(dispatcher, /ValuePattern\.Pattern/u);
  assert.match(dispatcher, /InvokePattern\.Pattern/u);
  assert.match(dispatcher, /WaitForSubmissionAsync/u);
  assert.match(dispatcher, /"codex-desktop-task"/u);
  assert.match(dispatcher, /"clipboard-fallback"/u);
  assert.doesNotMatch(dispatcher, /SendKeys|keybd_event|SetForegroundWindow/u);
});

test('desktop bridge gives automatic ImageGen dispatch enough time to obtain a submission receipt', async () => {
  const script = await read('desktop/PromptStudio.Desktop/MainWindow.BridgeScript.cs');
  assert.match(script, /call\('prepareBuiltinImagegen', input, 30000\)/u);
});
