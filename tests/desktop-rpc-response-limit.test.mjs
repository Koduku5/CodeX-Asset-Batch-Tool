import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const read = (relativePath) => readFile(new URL(`../${relativePath}`, import.meta.url), 'utf8');

test('desktop RPC responses enforce the one MiB limit while streaming', async () => {
  const sources = await Promise.all([
    read('desktop/PromptStudio.Desktop/DesktopRpcBridge.cs'),
    read('desktop/PromptStudio.Desktop/DesktopRpcBridge.ApiBatch.cs'),
    read('desktop/PromptStudio.Desktop/DesktopRpcBridge.Contracts.cs'),
    read('desktop/PromptStudio.Desktop/DesktopRpcBridge.GalleryRevision.cs')
  ]);
  const combined = sources.join('\n');
  const helper = sources[0].slice(
    sources[0].indexOf('private static async Task<byte[]> ReadLimitedResponseBytesAsync'),
    sources[0].indexOf('public async Task HandleAsync')
  );

  assert.match(helper, /ContentLength > MaxResponseBytes/u);
  assert.match(helper, /\(MaxResponseBytes \+ 1\) - checked\(\(int\)output\.Length\)/u);
  assert.match(helper, /Math\.Min\(buffer\.Length, remaining\)/u);
  assert.match(helper, /output\.Length \+ read > MaxResponseBytes/u);
  assert.equal(combined.match(/ReadLimitedResponseBytesAsync\(/gu)?.length, 8);
  assert.doesNotMatch(combined, /ReadAsByteArrayAsync/u);
});
