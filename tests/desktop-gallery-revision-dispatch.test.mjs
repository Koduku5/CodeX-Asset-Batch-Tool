import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const read = (relativePath) => readFile(new URL(`../${relativePath}`, import.meta.url), 'utf8');

test('gallery revision dispatch uses a dedicated bounded native RPC path', async () => {
  const [bridge, revisionBridge, script, declarations] = await Promise.all([
    read('desktop/PromptStudio.Desktop/DesktopRpcBridge.cs'),
    read('desktop/PromptStudio.Desktop/DesktopRpcBridge.GalleryRevision.cs'),
    read('desktop/PromptStudio.Desktop/MainWindow.BridgeScript.cs'),
    read('src/ui/types/desktop-bridge.d.ts')
  ]);

  assert.match(bridge, /"prepareGalleryImageRevision"\s*=>\s*await PrepareGalleryImageRevisionAsync/u);
  assert.match(revisionBridge, /property\.Name is not \("projectId" or "batchId"\)/u);
  assert.match(revisionBridge, /CreateNativeRequest\([\s\S]*gallery-revisions\/\{Uri\.EscapeDataString\(batchId\)\}\/prepare-handoff/u);
  assert.match(revisionBridge, /Path\.IsPathFullyQualified\(workingDirectory\)/u);
  assert.match(revisionBridge, /Directory\.Exists\(workingDirectory\)/u);
  assert.match(revisionBridge, /CodexDesktopTaskDispatcher\.DispatchAsync\([\s\S]*handoffText,[\s\S]*workingDirectory/u);
  assert.match(revisionBridge, /ReportGalleryRevisionDispatchReceiptAsync\([\s\S]*dispatch\.SessionDispatched/u);
  assert.match(revisionBridge, /gallery-revisions\/\{Uri\.EscapeDataString\(batchId\)\}\/dispatch-receipt/u);
  assert.match(revisionBridge, /controllerAccepted = false/u);
  assert.match(revisionBridge, /GalleryRevisionBatchIdPattern/u);
  assert.match(script, /call\('prepareGalleryImageRevision', input, 30000\)/u);
  assert.match(declarations, /prepareGalleryImageRevision\?: \(input: \{ projectId: string; batchId: string \}\)/u);
});
