import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const read = (relativePath) => readFile(new URL(`../${relativePath}`, import.meta.url), 'utf8');

test('desktop RPC responses enforce the one MiB limit while streaming', async () => {
  const sources = await Promise.all([
    read('desktop/PromptStudio.Desktop/DesktopRpcBridge.cs'),
    read('desktop/PromptStudio.Desktop/DesktopRpcBridge.ResponseReading.cs'),
    read('desktop/PromptStudio.Desktop/DesktopRpcBridge.ApiBatch.cs'),
    read('desktop/PromptStudio.Desktop/DesktopRpcBridge.Contracts.cs'),
    read('desktop/PromptStudio.Desktop/DesktopRpcBridge.GalleryExport.cs')
  ]);
  const combined = sources.join('\n');
  const helper = sources[1];

  assert.match(helper, /ContentLength > MaxResponseBytes/u);
  assert.match(helper, /\(MaxResponseBytes \+ 1\) - checked\(\(int\)output\.Length\)/u);
  assert.match(helper, /Math\.Min\(buffer\.Length, remaining\)/u);
  assert.match(helper, /output\.Length \+ read > MaxResponseBytes/u);
  assert.ok(sources[2].includes('ReadLimitedResponseBytesAsync('));
  assert.ok(sources[3].includes('ReadLimitedResponseBytesAsync('));
  assert.ok(sources[4].includes('ReadLimitedResponseBytesAsync('));
  assert.doesNotMatch(combined, /ReadAsByteArrayAsync/u);
});
