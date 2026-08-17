import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';


test('Node test runner isolates temporary artifacts while retaining four-way test concurrency', async () => {
  const [packageJson, runner] = await Promise.all([
    readFile('package.json', 'utf8').then(JSON.parse),
    readFile('tools/run-node-tests.mjs', 'utf8'),
  ]);

  assert.equal(packageJson.scripts['test:node'], 'node tools/run-node-tests.mjs');
  assert.match(runner, /'--test-concurrency=4'/u);
  for (const variable of ['TEMP', 'TMP', 'TMPDIR']) {
    assert.match(runner, new RegExp(`${variable}: temporaryRoot`, 'u'));
  }
});
