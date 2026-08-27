import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relativePath) => readFile(path.join(root, relativePath), 'utf8');

test('desktop ImageGen dispatch is owned by the background coordinator and confirms a real Codex submission', async () => {
  const dispatcher = await read('desktop/PromptStudio.Desktop/CodexDesktopTaskDispatcher.cs');
  const bridge = await read('desktop/PromptStudio.Desktop/DesktopRpcBridge.cs');
  const coordinator = await read('desktop/PromptStudio.Desktop/BuiltinGenerationCoordinator.cs');
  const receiptOutbox = await read('desktop/PromptStudio.Desktop/GalleryDispatchReceiptOutbox.cs');
  const contracts = await read('desktop/PromptStudio.Desktop/DesktopRpcBridge.Contracts.cs');

  assert.doesNotMatch(bridge, /prepareBuiltinImagegen|CodexDesktopTaskDispatcher|Clipboard\.SetText/u);
  assert.match(coordinator, /CodexDesktopTaskDispatcher\.DispatchAsync\(/u);
  assert.match(coordinator, /DispatchMode == CodexDesktopTaskDispatcher\.ManagedControllerMailboxDispatchMode/u);
  assert.match(coordinator, /ManagedControllerMailboxDispatchMode[\s\S]*SessionDispatched/u);
  assert.match(coordinator, /Path\.IsPathFullyQualified\(workingDirectory\)/u);
  assert.match(coordinator, /sessionDispatched = result\.SessionDispatched/u);
  assert.match(coordinator, /\/desktop\/builtin-generation\/pending-actions/u);
  assert.match(coordinator, /\/desktop\/gallery-revisions\/pending-actions/u);
  assert.match(coordinator, /DispatchGalleryAsync/u);
  assert.match(coordinator, /builtin-generation\/dispatch-receipt/u);
  assert.match(coordinator, /FlushGalleryDispatchReceiptsAsync/u);
  assert.match(coordinator, /_galleryReceiptOutbox\.AddAsync/u);
  assert.match(coordinator, /response\.IsSuccessStatusCode/u);
  assert.match(coordinator, /ReceiptDeliveryResult\.Retry/u);
  assert.match(receiptOutbox, /Environment\.SpecialFolder\.LocalApplicationData/u);
  assert.match(receiptOutbox, /gallery-dispatch-receipts\.v1\.json/u);
  assert.match(receiptOutbox, /managed-controller-mailbox/u);
  assert.match(receiptOutbox, /DesktopAtomicFile\.WriteTextAsync/u);
  assert.doesNotMatch(coordinator, /Clipboard\.|ClipboardFallback/u);
  assert.doesNotMatch(bridge, /Process\.Start|System\.Windows\.Automation|codex:\/\//u);
  assert.doesNotMatch(contracts, /System\.Windows\.Automation|codex:\/\/threads|Clipboard\./u);
  assert.match(contracts, /OpenCodexLogin[\s\S]*CodexLoginUriPolicy\.TryNormalize[\s\S]*Process\.Start/u);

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

test('renderer bridge exposes no manual builtin ImageGen handoff operation', async () => {
  const script = await read('desktop/PromptStudio.Desktop/MainWindow.BridgeScript.cs');
  assert.doesNotMatch(script, /prepareBuiltinImagegen/u);
});
