import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createExternalAssetRegistrationTargetGuard,
  executeExternalAssetWorkbookRegistration,
} from '../src/ui/features/workbench/external-asset-workbook-registration-operation.mjs';

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
};

const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

test('external workbook registration waits for register then refresh and opens configuration exactly once', async () => {
  const calls = [];
  const registration = deferred();
  const refresh = deferred();
  const expected = { registration: { assetCount: 415 } };

  const operation = executeExternalAssetWorkbookRegistration({
    registerWorkbook: () => {
      calls.push('register');
      return registration.promise;
    },
    refreshProject: () => {
      calls.push('refresh');
      return refresh.promise;
    },
    onRegistered: () => calls.push('open-configuration'),
    isProjectCurrent: () => true,
  });

  assert.deepEqual(calls, ['register']);

  registration.resolve(expected);
  await nextTurn();
  assert.deepEqual(calls, ['register', 'refresh']);

  refresh.resolve();
  assert.deepEqual(await operation, { result: expected, configurationOpened: true });
  assert.deepEqual(calls, ['register', 'refresh', 'open-configuration']);
  assert.equal(calls.filter((call) => call === 'open-configuration').length, 1);
});

test('external workbook registration does not open configuration when registration fails', async () => {
  const calls = [];
  const failure = new Error('registration failed');

  await assert.rejects(
    executeExternalAssetWorkbookRegistration({
      registerWorkbook: async () => {
        calls.push('register');
        throw failure;
      },
      refreshProject: async () => calls.push('refresh'),
      onRegistered: () => calls.push('open-configuration'),
      isProjectCurrent: () => true,
    }),
    (error) => error === failure,
  );

  assert.deepEqual(calls, ['register']);
});

test('external workbook registration does not open configuration when project refresh fails', async () => {
  const calls = [];
  const failure = new Error('refresh failed');

  await assert.rejects(
    executeExternalAssetWorkbookRegistration({
      registerWorkbook: async () => {
        calls.push('register');
        return { registration: { assetCount: 415 } };
      },
      refreshProject: async () => {
        calls.push('refresh');
        throw failure;
      },
      onRegistered: () => calls.push('open-configuration'),
      isProjectCurrent: () => true,
    }),
    (error) => error === failure,
  );

  assert.deepEqual(calls, ['register', 'refresh']);
});

test('external workbook registration does not refresh or open configuration after switching projects', async () => {
  const calls = [];
  const registration = deferred();
  let projectIsCurrent = true;
  const expected = { registration: { assetCount: 415 } };

  const operation = executeExternalAssetWorkbookRegistration({
    registerWorkbook: () => {
      calls.push('register');
      return registration.promise;
    },
    refreshProject: async () => calls.push('refresh'),
    onRegistered: () => calls.push('open-configuration'),
    isProjectCurrent: () => projectIsCurrent,
  });

  projectIsCurrent = false;
  registration.resolve(expected);

  assert.deepEqual(await operation, { result: expected, configurationOpened: false });
  assert.deepEqual(calls, ['register']);
});

test('external workbook registration is fenced as soon as a new selection intent starts', async () => {
  const calls = [];
  const registration = deferred();
  let activeProjectId = 'project-a';
  let selectionIntent = 7;
  const expected = { registration: { assetCount: 415 } };
  const registrationTargetIsCurrent = createExternalAssetRegistrationTargetGuard({
    projectId: activeProjectId,
    selectionIntent,
    readActiveProjectId: () => activeProjectId,
    readSelectionIntent: () => selectionIntent,
  });

  const operation = executeExternalAssetWorkbookRegistration({
    registerWorkbook: () => {
      calls.push('register');
      return registration.promise;
    },
    refreshProject: async () => calls.push('refresh'),
    onRegistered: () => calls.push('open-configuration'),
    isProjectCurrent: registrationTargetIsCurrent,
  });

  // The desktop selection RPC has started, but React still renders project A.
  selectionIntent += 1;
  assert.equal(activeProjectId, 'project-a');
  registration.resolve(expected);

  assert.deepEqual(await operation, { result: expected, configurationOpened: false });
  assert.deepEqual(calls, ['register']);
});

test('external workbook registration does not open configuration when project changes during refresh', async () => {
  const calls = [];
  const refresh = deferred();
  let projectIsCurrent = true;
  const expected = { registration: { assetCount: 415 } };

  const operation = executeExternalAssetWorkbookRegistration({
    registerWorkbook: async () => {
      calls.push('register');
      return expected;
    },
    refreshProject: () => {
      calls.push('refresh');
      return refresh.promise;
    },
    onRegistered: () => calls.push('open-configuration'),
    isProjectCurrent: () => projectIsCurrent,
  });

  await nextTurn();
  projectIsCurrent = false;
  refresh.resolve();

  assert.deepEqual(await operation, { result: expected, configurationOpened: false });
  assert.deepEqual(calls, ['register', 'refresh']);
});
