import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relativePath) => readFile(path.join(root, relativePath), 'utf8');





test('renderer bridge exposes no manual builtin ImageGen handoff operation', async () => {
  const script = await read('desktop/PromptStudio.Desktop/MainWindow.BridgeScript.cs');
  assert.doesNotMatch(script, /prepareBuiltinImagegen/u);
});
