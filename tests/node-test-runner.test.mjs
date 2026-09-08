import assert from 'node:assert/strict';
import { readFile, mkdir, mkdtemp, writeFile, rm, realpath, lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import test from 'node:test';


test('Node test runner isolates temporary artifacts while retaining four-way test concurrency', async () => {
  const [packageJson, runner] = await Promise.all([
    readFile('package.json', 'utf8').then(JSON.parse),
    readFile('tools/run-node-tests.mjs', 'utf8'),
  ]);

  assert.equal(packageJson.scripts['test:node'], 'node tools/run-node-tests.mjs');
  assert.match(runner, /'--test-concurrency=4'/u);
  assert.match(runner, /realpath\(tmpdir\(\)\)/u);
  for (const variable of ['TEMP', 'TMP', 'TMPDIR']) {
    assert.match(runner, new RegExp(`${variable}: temporaryRoot`, 'u'));
  }
});

test('runner uses an owned OS temporary tree, preserves test exit codes and cleans only that run', async (t) => {
  const fixture = await mkdtemp(join(tmpdir(), 'ka-runner-contract-'));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  await mkdir(join(fixture, 'tools'));
  await mkdir(join(fixture, 'tests'));
  await writeFile(join(fixture, 'tools', 'run-node-tests.mjs'), await readFile('tools/run-node-tests.mjs'));
  const recordPath = join(fixture, 'observed.json');
  await writeFile(join(fixture, 'keep.txt'), 'unrelated workspace content');
  await writeFile(join(fixture, 'tests', 'fixture.test.mjs'), `
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
test('isolated child', async () => {
  await writeFile(process.env.KA_RUNNER_RECORD, JSON.stringify({
    cwd: process.cwd(), temp: process.env.TEMP, tmp: process.env.TMP, tmpdir: process.env.TMPDIR
  }));
  assert.equal(process.env.KA_RUNNER_FAIL, 'no');
});
`);
  const observedRoots = [];
  const environment = { ...process.env };
  delete environment.NODE_TEST_CONTEXT;
  for (const fail of ['no', 'yes']) {
    const result = await promisify(execFile)(process.execPath, [join(fixture, 'tools', 'run-node-tests.mjs')], {
      cwd: resolve('tools'), windowsHide: true,
      env: { ...environment, KA_RUNNER_RECORD: recordPath, KA_RUNNER_FAIL: fail },
    }).then(() => 0, (error) => error.code);
    assert.equal(result, fail === 'yes' ? 1 : 0, 'child test failures remain failures');
    const recorded = JSON.parse(await readFile(recordPath, 'utf8'));
    assert.equal(recorded.cwd, fixture);
    assert.equal(recorded.tmp, recorded.temp);
    assert.equal(recorded.tmpdir, recorded.temp);
    assert.equal(dirname(recorded.temp), await realpath(tmpdir()));
    assert.equal(recorded.temp.startsWith(fixture), false);
    await assert.rejects(lstat(recorded.temp), { code: 'ENOENT' });
    assert.equal(await readFile(join(fixture, 'keep.txt'), 'utf8'), 'unrelated workspace content');
    observedRoots.push(recorded.temp);
  }
  assert.notEqual(observedRoots[0], observedRoots[1]);
});
