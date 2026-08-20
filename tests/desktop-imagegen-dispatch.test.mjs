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

  assert.match(bridge, /CodexDesktopTaskDispatcher\.DispatchAsync\(handoffText, workingDirectory\)/u);
  assert.match(bridge, /Path\.IsPathFullyQualified\(workingDirectory\)/u);
  assert.match(bridge, /sessionDispatched = dispatch\.SessionDispatched/u);
  assert.match(bridge, /dispatchMode = dispatch\.DispatchMode/u);
  assert.doesNotMatch(bridge, /Process\.Start|System\.Windows\.Automation|codex:\/\//u);
  assert.doesNotMatch(contracts, /Process\.Start|System\.Windows\.Automation/u);

  assert.match(dispatcher, /deepLink = \$"codex:\/\/threads\/new\?prompt=\{Uri\.EscapeDataString\(handoffText\)\}"/u);
  assert.match(dispatcher, /deepLink \+= \$"&path=\{Uri\.EscapeDataString\(workingDirectory\)\}"/u);
  assert.match(dispatcher, /ComposerMatches\(edit, handoffText\)/u);
  assert.match(dispatcher, /ValuePattern\.Pattern/u);
  assert.match(dispatcher, /TextPattern\.Pattern/u);
  assert.match(dispatcher, /NormalizeAutomationText/u);
  assert.match(dispatcher, /Replace\("\\r\\n", "\\n", StringComparison\.Ordinal\)/u);
  assert.match(dispatcher, /TrimEnd\('\\n'\)/u);
  assert.match(dispatcher, /InvokePattern\.Pattern/u);
  assert.match(dispatcher, /WaitForSubmission/u);
  assert.match(dispatcher, /"Send message"/u);
  assert.match(dispatcher, /"发送消息"/u);
  assert.match(dispatcher, /AutomationElement\.RootElement\.FindAll\([\s\S]*TreeScope\.Children/u);
  assert.match(dispatcher, /processIds\.Contains\(window\.Current\.ProcessId\)/u);
  assert.match(dispatcher, /"codex-desktop-task"/u);
  assert.match(dispatcher, /"clipboard-fallback"/u);
  assert.doesNotMatch(dispatcher, /SendKeys|keybd_event|SetForegroundWindow/u);
});

test('each Codex UI Automation dispatch stays on its dedicated background MTA thread', async () => {
  const [dispatcher, automationThread] = await Promise.all([
    read('desktop/PromptStudio.Desktop/CodexDesktopTaskDispatcher.cs'),
    read('desktop/PromptStudio.Desktop/CodexAutomationThread.cs'),
  ]);

  assert.match(dispatcher, /CodexAutomationThread\.RunAsync\(/u);
  assert.match(dispatcher, /\.ConfigureAwait\(false\)/u);
  assert.match(dispatcher, /ComposerTimeout = TimeSpan\.FromSeconds\(20\)/u);
  assert.match(dispatcher, /SubmissionTimeout = TimeSpan\.FromSeconds\(5\)/u);
  assert.match(dispatcher, /ComposerRetryDelay = TimeSpan\.FromMilliseconds\(250\)/u);
  assert.match(dispatcher, /SubmissionRetryDelay = TimeSpan\.FromMilliseconds\(100\)/u);
  assert.match(dispatcher, /WaitForRetry\(ComposerRetryDelay, cancellationToken\)/u);
  assert.match(dispatcher, /WaitForRetry\(SubmissionRetryDelay, cancellationToken\)/u);
  assert.match(dispatcher, /WaitHandle\.WaitOne\(delay\)[\s\S]*ThrowIfCancellationRequested\(\)/u);
  assert.doesNotMatch(dispatcher, /Task\.Run|Task\.Delay/u);
  assert.doesNotMatch(dispatcher, /Thread\.Join|CancellationToken\.Register|WaitHandle\.(?:Dispose|Close)/u);

  assert.match(automationThread, /new Thread\(/u);
  assert.match(automationThread, /TaskCreationOptions\.RunContinuationsAsynchronously/u);
  assert.match(automationThread, /IsBackground = true/u);
  assert.match(automationThread, /SetApartmentState\(ApartmentState\.MTA\)[\s\S]*thread\.Start\(\)/u);
  assert.match(automationThread, /TrySetResult\(operation\(cancellationToken\)\)/u);
  assert.match(automationThread, /TrySetCanceled\(error\.CancellationToken\)/u);
  assert.match(automationThread, /TrySetException\(error\)/u);
  assert.doesNotMatch(automationThread, /Task\.Run|Thread\.Join|CancellationToken\.Register/u);
});

test('desktop bridge gives automatic ImageGen dispatch enough time to obtain a submission receipt', async () => {
  const script = await read('desktop/PromptStudio.Desktop/MainWindow.BridgeScript.cs');
  assert.match(script, /call\('prepareBuiltinImagegen', input, 30000\)/u);
});
