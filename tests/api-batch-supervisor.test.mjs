import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { createApiBatchSupervisor } from '../src/server/api-batch-supervisor.mjs';

const makeChild = (pid = 1234) => {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  return child;
};

test('API batch supervisor owns lifecycle, rejects overlap, and exposes redacted failures', async () => {
  const child = makeChild();
  const supervisor = createApiBatchSupervisor({
    spawnImpl: () => child,
    createJobId: () => 'api-batch-test-1',
    now: (() => {
      let second = 0;
      return () => new Date(Date.UTC(2026, 7, 9, 0, 0, second++));
    })()
  });
  const starting = supervisor.start({
    projectId: 'alpha', executable: 'powershell.exe', argumentsList: ['-File', 'safe.ps1'],
    cwd: 'C:\\project', env: {}, redactions: ['top-secret']
  });
  child.emit('spawn');
  const accepted = await starting;
  assert.equal(accepted.status, 'running');
  await assert.rejects(supervisor.start({
    projectId: 'alpha', executable: 'powershell.exe', argumentsList: [], cwd: 'C:\\project', env: {}
  }), { code: 'API_BATCH_BUSY', status: 409 });

  child.stderr.write('password=top-secret failed');
  child.emit('close', 9, null);
  const finished = await accepted.completion;
  assert.equal(finished.status, 'failed');
  assert.equal(finished.exitCode, 9);
  assert.equal(finished.log.text.includes('top-secret'), false);
  assert.match(finished.log.text, /\[REDACTED\]/u);
  assert.equal(supervisor.getProjectStatus({ projectId: 'alpha' }).status, 'failed');
});

test('API batch supervisor terminates active process trees during shutdown', async () => {
  const child = makeChild(4321);
  const terminations = [];
  const supervisor = createApiBatchSupervisor({
    spawnImpl: () => child,
    terminateProcessTree: (...args) => terminations.push(args),
    createJobId: () => 'api-batch-test-2'
  });
  const starting = supervisor.start({
    projectId: 'beta', executable: 'powershell.exe', argumentsList: [], cwd: 'C:\\project', env: {}
  });
  child.emit('spawn');
  await starting;
  const stopping = supervisor.shutdown({ timeoutMs: 500 });
  child.emit('close', null, 'SIGTERM');
  await stopping;
  assert.equal(terminations.length, 1);
  assert.equal(terminations[0][0], child);
  assert.deepEqual(terminations[0][1], { force: false });
  assert.equal(supervisor.getProjectStatus({ projectId: 'beta' }).status, 'failed');
});

test('API batch supervisor rejects a child that closes before reporting spawn', async () => {
  const child = makeChild(9876);
  const supervisor = createApiBatchSupervisor({
    spawnImpl: () => child,
    createJobId: () => 'api-batch-test-early-close'
  });
  const starting = supervisor.start({
    projectId: 'gamma', executable: 'powershell.exe', argumentsList: [], cwd: 'C:\\project', env: {}
  });
  child.emit('close', 1, null);
  await assert.rejects(starting, { code: 'API_BATCH_START_FAILED' });
  assert.equal(supervisor.getProjectStatus({ projectId: 'gamma' }).status, 'failed');
});
