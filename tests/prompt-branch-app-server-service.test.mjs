import assert from 'node:assert/strict';
import test from 'node:test';

import {
  PromptBranchAppServerClassificationServiceError,
  createPromptBranchAppServerClassificationService,
  createUnavailablePromptBranchAppServerClassificationService
} from '../src/server/prompt-branch-classification/app-server-service.mjs';

const PROJECT_ID = 'project-0001';
const EXECUTION_ID = 'execution-0001';
const RUN_ID = `builtin-run-${'a'.repeat(32)}`;
const PRESET_CONFIRMED_AT = '2026-08-28T01:02:03.000Z';
const RUN_CREATED_AT = '2026-08-28T01:02:04.000Z';
const PROJECT_ROOT = 'D:\\KA\\projects\\project-0001';
const SCRIPTS_ROOT = 'D:\\KA\\engine\\scripts';
const CANDIDATE_FINGERPRINT = 'b'.repeat(64);

const serviceRunInput = (overrides = {}) => ({
  projectId: PROJECT_ID,
  executionId: EXECUTION_ID,
  runId: RUN_ID,
  expectedPresetConfirmedAt: PRESET_CONFIRMED_AT,
  runCreatedAt: RUN_CREATED_AT,
  ...overrides
});

const frozenScope = () => ({
  classificationScope: {
    version: 1,
    batchConfirmedAt: PRESET_CONFIRMED_AT,
    itemKeys: ['角色:CHAR-001'],
    hasMore: false,
    cursor: 1,
    candidateFingerprint: CANDIDATE_FINGERPRINT
  },
  candidateSnapshotReference: {
    version: 1,
    runId: RUN_ID,
    batchConfirmedAt: PRESET_CONFIRMED_AT,
    batchFingerprint: 'c'.repeat(64),
    candidateFingerprint: CANDIDATE_FINGERPRINT,
    scopeStartCursor: 0
  }
});

const projectRecord = ({
  identity = '12:34:5678',
  displayName = '测试项目',
  availability = 'available',
  rootPath = PROJECT_ROOT,
  projectId = PROJECT_ID
} = {}) => Object.freeze({
  metadata: Object.freeze({
    projectId,
    displayName,
    storageMode: 'isolated-project',
    availability
  }),
  rootPath,
  identity
});

const runnerResult = ({ failures = [] } = {}) => Object.freeze({
  referenceResults: Object.freeze([]),
  pageResults: Object.freeze([[Object.freeze({ key: '角色:CHAR-001' })]]),
  completedUnits: Object.freeze([]),
  failures: Object.freeze(failures),
  attemptCount: 2,
  toolRetryCount: 1,
  message: 'runner internal message must never escape'
});

const makeHarness = ({
  available = async () => {},
  records = [projectRecord(), projectRecord()],
  materialized = {
    projectId: PROJECT_ID,
    projectRoot: PROJECT_ROOT,
    scriptsRoot: SCRIPTS_ROOT
  },
  resolveScope = async () => frozenScope(),
  runRunner = async () => runnerResult(),
  commitResult = {
    processedCount: 4,
    semanticPageCount: 3,
    classificationFailureCount: 0
  }
} = {}) => {
  const calls = [];
  let recordIndex = 0;
  const session = {
    commitCalls: [],
    rollbackCalls: 0,
    async commit(...args) {
      calls.push(['commit', ...args]);
      this.commitCalls.push(args);
      return commitResult;
    },
    async rollback() {
      calls.push(['rollback']);
      this.rollbackCalls += 1;
    }
  };
  const service = createPromptBranchAppServerClassificationService({
    assertAppServerAvailable: async () => {
      calls.push(['available']);
      return available();
    },
    resolveProjectRecord: async (projectId) => {
      calls.push(['resolve', projectId]);
      const selected = records[Math.min(recordIndex, records.length - 1)];
      recordIndex += 1;
      return selected;
    },
    materializeProjectRuntime: async (input) => {
      calls.push(['materialize', input]);
      return materialized;
    },
    resolveClassificationScope: async (input) => {
      calls.push(['scope', input]);
      return resolveScope(input);
    },
    createClassificationSession: async (projectRoot, options) => {
      calls.push(['session', projectRoot, options]);
      return session;
    },
    appServerRunner: {
      async run(input) {
        calls.push(['runner', input]);
        return runRunner(input);
      }
    }
  });
  return { service, session, calls };
};

test('successful service run binds one exact project identity and returns a message-free summary', async () => {
  const { service, calls, session } = makeHarness();
  const controller = new AbortController();
  const progress = () => {};

  const result = await service.run(serviceRunInput({
    signal: controller.signal,
    onProgress: progress
  }));

  assert.deepEqual(result, {
    version: 1,
    projectId: PROJECT_ID,
    executionId: EXECUTION_ID,
    processedCount: 4,
    semanticPageCount: 3,
    classificationFailureCount: 0,
    attemptCount: 2,
    toolRetryCount: 1
  });
  assert.equal(Object.isFrozen(result), true);
  assert.equal(Object.hasOwn(result, 'message'), false);
  assert.deepEqual(calls.map(([name]) => name), [
    'available', 'resolve', 'materialize', 'resolve', 'scope', 'resolve',
    'session', 'runner', 'commit'
  ]);
  assert.deepEqual(calls[2][1], {
    projectId: PROJECT_ID,
    projectRoot: PROJECT_ROOT,
    expectedProjectRootIdentity: '12:34:5678'
  });
  assert.deepEqual(calls[4][1], {
    projectId: PROJECT_ID,
    runId: RUN_ID,
    expectedPresetConfirmedAt: PRESET_CONFIRMED_AT,
    runCreatedAt: RUN_CREATED_AT,
    signal: controller.signal
  });
  assert.equal(calls[6][1], PROJECT_ROOT);
  assert.equal(calls[6][2].softwareScriptsRoot, SCRIPTS_ROOT);
  assert.equal(calls[6][2].signal, controller.signal);
  assert.equal(calls[6][2].onProgress, progress);
  assert.deepEqual(calls[6][2].classificationScope, frozenScope().classificationScope);
  assert.deepEqual(
    calls[6][2].candidateSnapshotReference,
    frozenScope().candidateSnapshotReference
  );
  assert.deepEqual(calls[7][1].project, {
    projectId: PROJECT_ID,
    projectName: '测试项目',
    lane: 'generation',
    executionId: EXECUTION_ID
  });
  assert.equal(calls[7][1].signal, controller.signal);
  assert.equal(calls[7][1].onProgress, progress);
  assert.equal(session.rollbackCalls, 0);
});

test('runner classification failures are passed unchanged to the authoritative commit', async () => {
  const failures = [Object.freeze({
    version: 1,
    kind: 'page',
    key: '角色:CHAR-001',
    outcome: 'classification_failed',
    code: 'CODEX_CLASSIFICATION_TOOL_VIOLATION',
    message: 'internal diagnostic',
    retryCount: 1
  })];
  const rawResult = runnerResult({ failures });
  const { service, session } = makeHarness({
    runRunner: async () => rawResult,
    commitResult: {
      processedCount: 1,
      semanticPageCount: 1,
      classificationFailureCount: 1
    }
  });

  const result = await service.run(serviceRunInput());

  assert.equal(session.commitCalls.length, 1);
  assert.equal(session.commitCalls[0][0], rawResult.pageResults);
  assert.equal(session.commitCalls[0][1], rawResult.failures);
  assert.equal(result.classificationFailureCount, 1);
  assert.equal(JSON.stringify(result).includes('internal diagnostic'), false);
});

test('availability rejection happens before project lookup or state mutation', async () => {
  const unavailable = Object.assign(new Error('pin capability unavailable'), {
    code: 'CODEX_THREAD_PINNING_UNSUPPORTED'
  });
  const { service, calls } = makeHarness({
    available: async () => { throw unavailable; }
  });

  await assert.rejects(
    service.run(serviceRunInput()),
    (error) => error === unavailable
  );
  assert.deepEqual(calls.map(([name]) => name), ['available']);
});

test('deterministic runner failure rolls back the classification transaction', async () => {
  const deterministic = Object.assign(new Error('deterministic runner failure'), {
    code: 'CODEX_CLASSIFICATION_REJECTED',
    outcomeUnknown: false
  });
  const { service, session, calls } = makeHarness({
    runRunner: async () => { throw deterministic; }
  });

  await assert.rejects(
    service.run(serviceRunInput()),
    (error) => error === deterministic
  );
  assert.equal(session.rollbackCalls, 1);
  assert.equal(calls.at(-1)[0], 'rollback');
});

test('protected recovery evidence is preserved without blind rollback', async (t) => {
  for (const marker of [
    ['protectedRecovery', true],
    ['outcomeUnknown', true],
    ['classificationBusinessCommitted', true]
  ]) {
    await t.test(marker[0], async () => {
      const protectedError = Object.assign(new Error('do not rollback'), {
        code: 'CODEX_CLASSIFICATION_RECOVERY_REQUIRED',
        [marker[0]]: marker[1]
      });
      const { service, session } = makeHarness({
        runRunner: async () => { throw protectedError; }
      });

      await assert.rejects(
        service.run(serviceRunInput()),
        (error) => error === protectedError
      );
      assert.equal(session.rollbackCalls, 0);
    });
  }
});

test('a resolved business commit with an invalid summary is never rolled back', async () => {
  const { service, session } = makeHarness({
    commitResult: {
      processedCount: 1,
      semanticPageCount: 1,
      classificationFailureCount: -1
    }
  });

  await assert.rejects(
    service.run(serviceRunInput()),
    (error) => error.code === 'CODEX_CLASSIFICATION_COMMIT_RESULT_INVALID'
      && error.classificationBusinessCommitted === true
  );
  assert.equal(session.rollbackCalls, 0);
});

test('project identity change during materialization fails closed before session creation', async () => {
  const { service, calls } = makeHarness({
    records: [projectRecord(), projectRecord({ identity: '12:99:5678' })]
  });

  await assert.rejects(
    service.run(serviceRunInput()),
    (error) => error instanceof PromptBranchAppServerClassificationServiceError
      && error.code === 'CODEX_CLASSIFICATION_PROJECT_IDENTITY_CHANGED'
  );
  assert.deepEqual(calls.map(([name]) => name), [
    'available', 'resolve', 'materialize', 'resolve'
  ]);
});

test('project identity change while freezing classification scope fails before session creation', async () => {
  const { service, calls } = makeHarness({
    records: [
      projectRecord(),
      projectRecord(),
      projectRecord({ identity: '12:99:5678' })
    ]
  });

  await assert.rejects(
    service.run(serviceRunInput()),
    (error) => error instanceof PromptBranchAppServerClassificationServiceError
      && error.code === 'CODEX_CLASSIFICATION_PROJECT_IDENTITY_CHANGED'
  );
  assert.deepEqual(calls.map(([name]) => name), [
    'available', 'resolve', 'materialize', 'resolve', 'scope', 'resolve'
  ]);
});

test('scope and candidate reference mismatch is blocked before opening a transaction', async () => {
  const mismatched = frozenScope();
  mismatched.candidateSnapshotReference.candidateFingerprint = 'd'.repeat(64);
  const { service, calls } = makeHarness({ resolveScope: async () => mismatched });

  await assert.rejects(
    service.run(serviceRunInput()),
    (error) => error instanceof PromptBranchAppServerClassificationServiceError
      && error.code === 'CODEX_CLASSIFICATION_SCOPE_INVALID'
  );
  assert.deepEqual(calls.map(([name]) => name), [
    'available', 'resolve', 'materialize', 'resolve', 'scope'
  ]);
});

test('candidate reference cursor outside the frozen scope is blocked before opening a transaction', async () => {
  const mismatched = frozenScope();
  mismatched.candidateSnapshotReference.scopeStartCursor = 2;
  const { service, calls } = makeHarness({ resolveScope: async () => mismatched });

  await assert.rejects(
    service.run(serviceRunInput()),
    (error) => error instanceof PromptBranchAppServerClassificationServiceError
      && error.code === 'CODEX_CLASSIFICATION_SCOPE_INVALID'
  );
  assert.deepEqual(calls.map(([name]) => name), [
    'available', 'resolve', 'materialize', 'resolve', 'scope'
  ]);
});

test('invalid project records and runtime root mismatches fail closed', async (t) => {
  await t.test('invalid project record', async () => {
    const { service, calls } = makeHarness({
      records: [projectRecord({ availability: 'unavailable' })]
    });
    await assert.rejects(
      service.run(serviceRunInput()),
      (error) => error instanceof PromptBranchAppServerClassificationServiceError
        && error.code === 'CODEX_CLASSIFICATION_PROJECT_INVALID'
    );
    assert.deepEqual(calls.map(([name]) => name), ['available', 'resolve']);
  });

  await t.test('materialized runtime mismatch', async () => {
    const { service, calls } = makeHarness({
      materialized: {
        projectId: PROJECT_ID,
        projectRoot: 'D:\\KA\\projects\\another-project',
        scriptsRoot: SCRIPTS_ROOT
      }
    });
    await assert.rejects(
      service.run(serviceRunInput()),
      (error) => error instanceof PromptBranchAppServerClassificationServiceError
        && error.code === 'CODEX_CLASSIFICATION_RUNTIME_INVALID'
    );
    assert.deepEqual(calls.map(([name]) => name), ['available', 'resolve', 'materialize']);
  });
});

test('factory rejects missing dedicated App Server dependencies', () => {
  assert.throws(
    () => createPromptBranchAppServerClassificationService({}),
    /dependencies are invalid/u
  );
});

test('non-App-Server environments expose a generic unavailable classification seam', async () => {
  const service = createUnavailablePromptBranchAppServerClassificationService();
  assert.equal(Object.isFrozen(service), true);
  for (const operation of [
    () => service.assertAvailable(),
    () => service.run(serviceRunInput())
  ]) {
    await assert.rejects(
      operation(),
      (error) => error instanceof PromptBranchAppServerClassificationServiceError
        && error.code === 'CODEX_APP_SERVER_CLASSIFICATION_UNAVAILABLE'
    );
  }
});
