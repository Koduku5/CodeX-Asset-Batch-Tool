import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

test('development launcher keeps the API, browser capability token and native Vite config loader', async () => {
  const source = await readFile(new URL('../tools/dev.mjs', import.meta.url), 'utf8');
  assert.match(source, /KA_BROWSER_ALLOWED_ORIGIN: 'http:\/\/127\.0\.0\.1:4173'/u);
  assert.match(source, /KA_BROWSER_SESSION_TOKEN: browserSessionToken/u);
  assert.match(source, /KA_PROMPT_STUDIO_PORT: '4174'/u);
  assert.match(source, /'--configLoader', 'native'/u);
  assert.match(source, /'--port', '4173', '--strictPort'/u);
});
