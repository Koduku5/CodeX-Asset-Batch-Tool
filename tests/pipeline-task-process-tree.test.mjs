import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';

import { createProcessTreeTerminator } from '../src/server/pipeline-task/process-tree.mjs';

test('Windows task termination targets the complete PID tree and escalates with /F', () => {
  const calls = [];
  const spawnImpl = (...args) => {
    calls.push(args);
    const killer = new EventEmitter();
    killer.unref = () => {};
    return killer;
  };
  const terminate = createProcessTreeTerminator({
    platform: 'win32',
    spawnImpl,
    killImpl: () => { throw new Error('must not use POSIX process groups'); }
  });
  const child = { pid: 2468, kill: () => { throw new Error('unexpected fallback'); } };

  terminate(child, { force: false });
  terminate(child, { force: true });

  assert.deepEqual(calls.map(([executable, argumentsList, options]) => ({
    executable, argumentsList, options
  })), [{
    executable: 'taskkill.exe',
    argumentsList: ['/PID', '2468', '/T'],
    options: { windowsHide: true, shell: false, stdio: 'ignore' }
  }, {
    executable: 'taskkill.exe',
    argumentsList: ['/PID', '2468', '/T', '/F'],
    options: { windowsHide: true, shell: false, stdio: 'ignore' }
  }]);
});

test('Unix task termination signals the detached process group', () => {
  const calls = [];
  const terminate = createProcessTreeTerminator({
    platform: 'linux',
    spawnImpl: () => { throw new Error('must not spawn taskkill'); },
    killImpl: (...args) => calls.push(args)
  });
  const child = { pid: 8642, kill: () => { throw new Error('unexpected fallback'); } };

  terminate(child, { force: false });
  terminate(child, { force: true });

  assert.deepEqual(calls, [[-8642, 'SIGTERM'], [-8642, 'SIGKILL']]);
});
