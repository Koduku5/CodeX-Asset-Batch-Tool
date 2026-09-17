import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  acquirePipelineLock,
  acquireProjectExecutionLease,
  readPipelineLock,
  readProjectExecutionLease,
  releasePipelineLock,
  releaseProjectExecutionLease
} from '../engine/scripts/lib/pipeline_runtime.mjs';
import { PipelineTransactionProtocolError } from '../engine/scripts/lib/pipeline-runtime/transaction-protocol.mjs';
import { screenplayStoragePaths } from '../engine/scripts/lib/project-storage-layout.mjs';
import { createProjectExecutionCoordinator } from '../src/server/project-execution-coordinator.mjs';
import { ensureCurrentProjectLayoutV4 } from '../src/server/project-storage/current-project-layout.mjs';
import { getSnapshot } from '../src/server/workbench-snapshot.mjs';

const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
const makeFixture = async (context, options = {}) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-execution-coordinator-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const cacheDir = path.join(root, 'cache', 'screenplay');
  await ensureCurrentProjectLayoutV4(root);
  const coordinator = createProjectExecutionCoordinator({
    resolveProjectRoot: async () => root,
    now: () => new Date('2026-08-10T01:00:00.000Z'),
    ...options
  });
  return { root, cacheDir, coordinator };
};

test('a prepared ImageGen handoff atomically blocks pipeline starts until released', async (context) => {
  const { cacheDir, coordinator } = await makeFixture(context);
  const executionId = `execution-${'c'.repeat(32)}`;
  const imagegen = await coordinator.beginBuiltinImagegen({ projectId: 'project-a', executionId });
  const lease = await readProjectExecutionLease(cacheDir);
  assert.equal(lease.executionId, executionId);
  assert.equal(lease.owner, 'builtin-imagegen');
  assert.equal(await coordinator.isProjectBusy('project-a'), true);
  await assert.rejects(
    coordinator.acquirePipelineTask({ projectId: 'project-a', action: 'run-full-pipeline' }),
    (error) => error.code === 'PROJECT_TASK_BUSY' && error.status === 409
  );

  await coordinator.release(imagegen);
  assert.equal(await coordinator.isProjectBusy('project-a'), false);
  const pipeline = await coordinator.acquirePipelineTask({
    projectId: 'project-a', action: 'run-full-pipeline'
  });
  assert.equal((await readProjectExecutionLease(cacheDir)).owner, 'pipeline');
  await coordinator.release(pipeline);
  assert.equal(await readProjectExecutionLease(cacheDir), null);
});

test('a long-running builtin ImageGen execution renews and rotates its exact durable lease', async (context) => {
  let clock = new Date('2026-08-10T01:00:00.000Z');
  const { cacheDir, coordinator } = await makeFixture(context, {
    now: () => new Date(clock),
    builtinLeaseMs: 15 * 60 * 1000
  });
  const executionId = `execution-${'d'.repeat(32)}`;
  const initial = await coordinator.beginBuiltinImagegen({
    projectId: 'project-a',
    executionId
  });
  assert.equal(initial.startedAt, '2026-08-10T01:00:00.000Z');
  assert.equal((await readProjectExecutionLease(cacheDir)).expiresAt, '2026-08-10T01:15:00.000Z');

  clock = new Date('2026-08-10T01:10:00.000Z');
  const renewed = await coordinator.renewBuiltinImagegen(initial);
  assert.equal(renewed.executionId, executionId);
  assert.equal(renewed.owner, 'builtin-imagegen');
  assert.equal(renewed.startedAt, initial.startedAt);
  assert.notEqual(renewed.token, initial.token);
  const persisted = await readProjectExecutionLease(cacheDir);
  assert.equal(persisted.expiresAt, '2026-08-10T01:25:00.000Z');
  assert.equal(persisted.token, renewed.token);
  await assert.rejects(coordinator.release(initial), /不属于当前执行会话/u);
  assert.equal(await coordinator.release(renewed), true);
  assert.equal(await readProjectExecutionLease(cacheDir), null);
});

test('both Gallery ImageGen lanes coexist only with the ordinary builtin ImageGen lease', async (context) => {
  const { cacheDir, coordinator } = await makeFixture(context);
  const imagegen = await coordinator.beginBuiltinImagegen({
    projectId: 'project-a',
    executionId: `execution-${'9'.repeat(32)}`
  });
  const ordinaryImageLockPath = screenplayStoragePaths(cacheDir).pipelineLock;
  const ordinaryImageLock = await acquirePipelineLock(ordinaryImageLockPath, {
    kind: 'image_generation',
    key: '角色:CHAR-001-EP1',
    leaseMode: 'durable',
    executionId: imagegen.executionId
  });
  await writeFile(screenplayStoragePaths(cacheDir).imageProgress, json({
    version: 3,
    items: {
      '角色:CHAR-001-EP1': { status: 'generating', backend: 'builtin' }
    }
  }), 'utf8');
  assert.equal(await coordinator.canDispatchGalleryDerivation('project-a'), true);
  assert.equal(await coordinator.canDispatchGalleryImagegen('project-a', 'gallery-revision'), true);
  assert.equal(await coordinator.canDispatchGalleryImagegen('project-a', 'gallery-derivation'), true);
  let admitted = 0;
  await coordinator.withGalleryImagegenAdmission('project-a', 'gallery-revision', async () => {
    admitted += 1;
    assert.equal((await readProjectExecutionLease(cacheDir)).owner, 'builtin-imagegen');
    const guard = await readPipelineLock(screenplayStoragePaths(cacheDir).operationLock);
    assert.equal(guard.kind, 'gallery_imagegen_dispatch');
    assert.equal(guard.key, 'project-a:gallery-revision');
  });
  await coordinator.withGalleryDerivationAdmission('project-a', async () => {
    admitted += 1;
    assert.equal((await readProjectExecutionLease(cacheDir)).owner, 'builtin-imagegen');
    const guard = await readPipelineLock(screenplayStoragePaths(cacheDir).operationLock);
    assert.equal(guard.kind, 'gallery_imagegen_dispatch');
    assert.equal(guard.key, 'project-a:gallery-derivation');
  });
  await coordinator.withGalleryMutationAdmission('project-a', async () => {
    admitted += 1;
    assert.equal((await readProjectExecutionLease(cacheDir)).owner, 'builtin-imagegen');
    const guard = await readPipelineLock(screenplayStoragePaths(cacheDir).operationLock);
    assert.equal(guard.kind, 'gallery_mutation');
    assert.equal(guard.key, 'project-a');
  });
  assert.equal(admitted, 3);
  await releasePipelineLock(ordinaryImageLockPath, {
    token: ordinaryImageLock.token,
    executionId: imagegen.executionId
  });
  await writeFile(screenplayStoragePaths(cacheDir).imageProgress, json({ version: 3, items: {} }), 'utf8');
  await coordinator.release(imagegen);

  const pipeline = await coordinator.acquirePipelineTask({
    projectId: 'project-a', action: 'run-full-pipeline'
  });
  assert.equal(await coordinator.canDispatchGalleryDerivation('project-a'), false);
  assert.equal(await coordinator.canDispatchGalleryImagegen('project-a', 'gallery-revision'), false);
  await assert.rejects(
    coordinator.withGalleryImagegenAdmission('project-a', 'gallery-revision', async () => {}),
    (error) => error.code === 'PROJECT_TASK_BUSY' && error.status === 409
  );
  await assert.rejects(
    coordinator.withGalleryDerivationAdmission('project-a', async () => {}),
    (error) => error.code === 'PROJECT_TASK_BUSY' && error.status === 409
  );
  await assert.rejects(
    coordinator.withGalleryMutationAdmission('project-a', async () => {}),
    (error) => error.code === 'PROJECT_TASK_BUSY' && error.status === 409
  );
  await coordinator.release(pipeline);

  await coordinator.withApiBatchExecution('project-a', 'generate', async () => {
    assert.equal(await coordinator.canDispatchGalleryDerivation('project-a'), false);
    await assert.rejects(
      coordinator.withGalleryDerivationAdmission('project-a', async () => {}),
      (error) => error.code === 'PROJECT_TASK_BUSY' && error.status === 409
    );
    await assert.rejects(
      coordinator.withGalleryMutationAdmission('project-a', async () => {}),
      (error) => error.code === 'PROJECT_TASK_BUSY' && error.status === 409
    );
  });
});

test('external asset registration uses an exclusive mutation guard without publishing an execution lease', async (context) => {
  const { root, cacheDir, coordinator } = await makeFixture(context);
  const operationLockPath = screenplayStoragePaths(cacheDir).operationLock;
  let invoked = 0;

  await coordinator.withExternalAssetRegistrationAdmission('project-a', async () => {
    invoked += 1;
    assert.equal(await readProjectExecutionLease(cacheDir), null);
    const guard = await readPipelineLock(operationLockPath);
    assert.equal(guard.kind, 'external_asset_registration');
    assert.equal(guard.key, 'project-a');

    const snapshot = await getSnapshot(root);
    assert.equal(snapshot.pipeline.currentTask, null);
    assert.equal(snapshot.pipeline.execution.liveness, 'stopped');
    assert.equal(snapshot.pipeline.execution.owner, null);

    await assert.rejects(
      coordinator.acquirePipelineTask({ projectId: 'project-a', action: 'build-builtin-queue' }),
      (error) => error.code === 'PROJECT_TASK_BUSY' && error.status === 409
    );
    assert.equal(await readProjectExecutionLease(cacheDir), null);
    await assert.rejects(
      coordinator.beginBuiltinImagegen({
        projectId: 'project-a', executionId: `execution-${'8'.repeat(32)}`
      }),
      (error) => error.code === 'PROJECT_TASK_BUSY' && error.status === 409
    );
    assert.equal(await readProjectExecutionLease(cacheDir), null);
    await assert.rejects(
      coordinator.withProjectDeletion('project-a', async () => {}),
      (error) => error.code === 'PROJECT_TASK_BUSY' && error.status === 409
    );
  });

  assert.equal(invoked, 1);
  assert.equal(await readPipelineLock(operationLockPath), null);
  assert.equal(await readProjectExecutionLease(cacheDir), null);
});

test('external asset registration is rejected by a pausing screenplay run authority', async (context) => {
  const { cacheDir, coordinator } = await makeFixture(context);
  const storage = screenplayStoragePaths(cacheDir);
  await mkdir(path.dirname(storage.screenplayRunState), { recursive: true });
  await writeFile(storage.screenplayRunState, json({
    protocolVersion: 1,
    runId: 'screenplay-run-pausing',
    lifecycle: 'pausing'
  }), 'utf8');
  let mutationCalls = 0;

  await assert.rejects(
    coordinator.withExternalAssetRegistrationAdmission('project-a', async () => {
      mutationCalls += 1;
    }),
    (error) => error.code === 'PROJECT_TASK_BUSY' && error.status === 409
  );
  assert.equal(mutationCalls, 0);
  assert.equal(await readPipelineLock(storage.operationLock), null);
});

test('project deletion passes a paused screenplay run to the operation-owned quiescence boundary', async (context) => {
  const { cacheDir, coordinator } = await makeFixture(context);
  const storage = screenplayStoragePaths(cacheDir);
  await mkdir(path.dirname(storage.screenplayRunState), { recursive: true });
  await writeFile(storage.screenplayRunState, json({
    protocolVersion: 1,
    runId: 'screenplay-run-paused',
    lifecycle: 'paused'
  }), 'utf8');
  let deletionCalls = 0;

  const result = await coordinator.withProjectDeletion('project-a', async () => {
    deletionCalls += 1;
    return 'quiesced-and-deleted';
  });

  assert.equal(result, 'quiesced-and-deleted');
  assert.equal(deletionCalls, 1);
  assert.equal(await readProjectExecutionLease(cacheDir), null);
});

test('project deletion accepts terminal screenplay run authorities', async (context) => {
  for (const lifecycle of ['completed', 'cancelled']) {
    await context.test(lifecycle, async (subtest) => {
      const { cacheDir, coordinator } = await makeFixture(subtest);
      const storage = screenplayStoragePaths(cacheDir);
      await mkdir(path.dirname(storage.screenplayRunState), { recursive: true });
      await writeFile(storage.screenplayRunState, json({
        protocolVersion: 1,
        runId: `screenplay-run-${lifecycle}`,
        lifecycle
      }), 'utf8');

      const result = await coordinator.withProjectDeletion(
        'project-a',
        async () => `deleted-${lifecycle}`
      );

      assert.equal(result, `deleted-${lifecycle}`);
      assert.equal(await readProjectExecutionLease(cacheDir), null);
    });
  }
});

test('screenplay workbook deletion guard drains only its owned lock without an execution lease', async (context) => {
  const { cacheDir, coordinator } = await makeFixture(context);
  const storage = screenplayStoragePaths(cacheDir);
  const workbookLock = await acquirePipelineLock(storage.pipelineLock, {
    kind: 'workbook_build', key: 'current-formal', leaseMode: 'transient'
  });
  await assert.rejects(
    coordinator.withProjectExecution('project-a', async () => {}),
    (error) => error.code === 'PROJECT_TASK_BUSY' && error.status === 409
  );
  const result = await coordinator.withProjectDeletion('project-a', async () => {
    assert.equal(await readProjectExecutionLease(cacheDir), null);
    const deletionGuard = await readPipelineLock(storage.operationLock);
    assert.equal(deletionGuard.kind, 'project_deletion');
    assert.equal(deletionGuard.key, 'project-a');
    await assert.rejects(
      coordinator.acquirePipelineTask({ projectId: 'project-a', action: 'split' }),
      (error) => error.code === 'PROJECT_TASK_BUSY' && error.status === 409
    );
    await releasePipelineLock(storage.pipelineLock, {
      kind: 'workbook_build', key: 'current-formal', token: workbookLock.token
    });
    return 'drained-and-deleted';
  });

  assert.equal(result, 'drained-and-deleted');
  assert.equal(await readPipelineLock(storage.pipelineLock), null);
  assert.equal(await readPipelineLock(storage.operationLock), null);
  assert.equal(await readProjectExecutionLease(cacheDir), null);
});

test('screenplay workbook deletion guard releases its operation lock when quiescence fails', async (context) => {
  const { cacheDir, coordinator } = await makeFixture(context);
  const storage = screenplayStoragePaths(cacheDir);
  const workbookLock = await acquirePipelineLock(storage.pipelineLock, {
    kind: 'workbook_build', key: 'current-formal', leaseMode: 'transient'
  });
  const failure = Object.assign(new Error('quiescence failed'), { code: 'QUIESCENCE_FAILED' });

  await assert.rejects(
    coordinator.withProjectDeletion('project-a', async () => { throw failure; }),
    (error) => error === failure
  );

  assert.equal((await readPipelineLock(storage.pipelineLock)).token, workbookLock.token);
  assert.equal(await readPipelineLock(storage.operationLock), null);
  assert.equal(await readProjectExecutionLease(cacheDir), null);
  await releasePipelineLock(storage.pipelineLock, { token: workbookLock.token });
});

test('completed workbook repair admission and project deletion authority exclude each other', async (context) => {
  const { coordinator } = await makeFixture(context);
  let releaseRepair;
  let reportRepairEntered;
  const repairGate = new Promise((resolve) => { releaseRepair = resolve; });
  const repairEntered = new Promise((resolve) => { reportRepairEntered = resolve; });
  const repairing = coordinator.withScreenplayWorkbookRepair('project-a', async () => {
    reportRepairEntered();
    await repairGate;
  });
  await repairEntered;
  await assert.rejects(
    coordinator.withProjectDeletion('project-a', async () => {}),
    { code: 'PROJECT_TASK_BUSY' }
  );
  releaseRepair();
  await repairing;

  let releaseDeletion;
  let reportDeletionEntered;
  const deletionGate = new Promise((resolve) => { releaseDeletion = resolve; });
  const deletionEntered = new Promise((resolve) => { reportDeletionEntered = resolve; });
  const deleting = coordinator.withProjectDeletion('project-a', async () => {
    reportDeletionEntered();
    await deletionGate;
  });
  await deletionEntered;
  await assert.rejects(
    coordinator.withScreenplayWorkbookRepair('project-a', async () => {}),
    { code: 'PROJECT_TASK_BUSY' }
  );
  releaseDeletion();
  await deleting;
});

test('screenplay workbook deletion guard fails closed for competing project state', async (context) => {
  const cases = [
    {
      name: 'active execution lease',
      prepare: async ({ cacheDir }) => {
        const lease = await acquireProjectExecutionLease(cacheDir, {
          executionId: `execution-${'9'.repeat(32)}`,
          owner: 'builtin-imagegen',
          state: 'prepared',
          phase: 'generation',
          label: 'competing generation',
          startedAt: '2026-08-10T01:00:00.000Z',
          expiresAt: '2026-08-10T01:15:00.000Z'
        });
        return async () => releaseProjectExecutionLease(cacheDir, {
          executionId: lease.executionId, owner: lease.owner, token: lease.token
        });
      }
    },
    {
      name: 'pending transaction',
      fixtureOptions: { recoverTransaction: async () => undefined },
      prepare: async ({ storage }) => {
        await writeFile(storage.transactionJournal, json({ state: 'pending' }), 'utf8');
        return async () => rm(storage.transactionJournal, { force: true });
      }
    },
    {
      name: 'active image progress',
      prepare: async ({ storage }) => {
        await writeFile(storage.imageProgress, json({
          version: 3,
          items: { asset: { backend: 'builtin', status: 'generating' } }
        }), 'utf8');
        return async () => rm(storage.imageProgress, { force: true });
      }
    },
    {
      name: 'competing operation lock',
      expectedOperationLockKind: 'gallery_mutation',
      prepare: async ({ storage }) => {
        const lock = await acquirePipelineLock(storage.operationLock, {
          kind: 'gallery_mutation', key: 'project-a', leaseMode: 'transient'
        });
        return async () => releasePipelineLock(storage.operationLock, { token: lock.token });
      }
    }
  ];

  for (const scenario of cases) {
    await context.test(scenario.name, async (subtest) => {
      const fixture = await makeFixture(subtest, scenario.fixtureOptions);
      const storage = screenplayStoragePaths(fixture.cacheDir);
      const workbookLock = await acquirePipelineLock(storage.pipelineLock, {
        kind: 'workbook_build', key: 'current-formal', leaseMode: 'transient'
      });
      const cleanupBlocker = await scenario.prepare({ ...fixture, storage });
      let deletionCalls = 0;

      await assert.rejects(
        fixture.coordinator.withProjectDeletion('project-a', async () => {
          deletionCalls += 1;
        }),
        (error) => error.code === 'PROJECT_TASK_BUSY'
          || error.code === 'PROJECT_TRANSACTION_RECOVERY_FAILED'
      );

      assert.equal(deletionCalls, 0);
      assert.equal((await readPipelineLock(storage.pipelineLock)).token, workbookLock.token);
      assert.equal(
        (await readPipelineLock(storage.operationLock))?.kind ?? null,
        scenario.expectedOperationLockKind ?? null
      );
      await cleanupBlocker();
      await releasePipelineLock(storage.pipelineLock, { token: workbookLock.token });
    });
  }
});

test('project deletion rejects workbook-like and unknown main locks outside the screenplay whitelist', async (context) => {
  const cases = [
    { name: 'legacy workbook', kind: 'workbook_build', key: 'workbook', leaseMode: 'transient' },
    { name: 'durable current formal', kind: 'workbook_build', key: 'current-formal', leaseMode: 'durable' },
    { name: 'unknown lock', kind: 'unknown_work', key: 'current-formal', leaseMode: 'transient' }
  ];
  for (const scenario of cases) {
    await context.test(scenario.name, async (subtest) => {
      const { cacheDir, coordinator } = await makeFixture(subtest);
      const storage = screenplayStoragePaths(cacheDir);
      const lock = await acquirePipelineLock(storage.pipelineLock, scenario);
      let deletionCalls = 0;

      await assert.rejects(
        coordinator.withProjectDeletion('project-a', async () => { deletionCalls += 1; }),
        (error) => error.code === 'PROJECT_TASK_BUSY' && error.status === 409
      );

      assert.equal(deletionCalls, 0);
      assert.equal(await readPipelineLock(storage.operationLock), null);
      await releasePipelineLock(storage.pipelineLock, { token: lock.token });
    });
  }
});

test('external asset registration rejects every live ImageGen execution before mutation', async (context) => {
  const { cacheDir, coordinator } = await makeFixture(context);
  const imagegen = await coordinator.beginBuiltinImagegen({
    projectId: 'project-a', executionId: `execution-${'7'.repeat(32)}`
  });
  let mutationCalls = 0;
  await assert.rejects(
    coordinator.withExternalAssetRegistrationAdmission('project-a', async () => {
      mutationCalls += 1;
    }),
    (error) => error.code === 'PROJECT_TASK_BUSY' && error.status === 409
  );
  assert.equal(mutationCalls, 0);
  assert.equal((await readProjectExecutionLease(cacheDir)).owner, 'builtin-imagegen');
  await coordinator.release(imagegen);
});

test('registration completion hands off immediately to a losing execution-claim race', async (context) => {
  const { cacheDir, coordinator } = await makeFixture(context);
  const operationLockPath = screenplayStoragePaths(cacheDir).operationLock;
  let raceLease;

  await coordinator.withExternalAssetRegistrationAdmission('project-a', async () => {
    const executionId = `execution-${'5'.repeat(32)}`;
    raceLease = await acquireProjectExecutionLease(cacheDir, {
      executionId,
      owner: 'pipeline',
      state: 'queued',
      phase: 'excel',
      label: 'racing claim',
      action: 'build-builtin-queue'
    });
  });

  assert.equal(await readPipelineLock(operationLockPath), null);
  assert.equal((await readProjectExecutionLease(cacheDir)).executionId, raceLease.executionId);
  await releaseProjectExecutionLease(cacheDir, {
    executionId: raceLease.executionId,
    owner: raceLease.owner,
    token: raceLease.token
  });
  assert.equal(await readProjectExecutionLease(cacheDir), null);
});

test('external registration recovers an expired execution lease before acquiring its guard', async (context) => {
  const { cacheDir, coordinator } = await makeFixture(context);
  await acquireProjectExecutionLease(cacheDir, {
    executionId: `execution-${'6'.repeat(32)}`,
    owner: 'builtin-imagegen',
    state: 'prepared',
    phase: 'generation',
    label: 'expired registration blocker',
    startedAt: '2026-08-10T00:00:00.000Z',
    expiresAt: '2026-08-10T00:05:00.000Z'
  });
  let mutationCalls = 0;

  await coordinator.withExternalAssetRegistrationAdmission('project-a', async () => {
    mutationCalls += 1;
    assert.equal(await readProjectExecutionLease(cacheDir), null);
  });

  assert.equal(mutationCalls, 1);
  assert.equal(await readProjectExecutionLease(cacheDir), null);
  assert.equal(await readPipelineLock(screenplayStoragePaths(cacheDir).operationLock), null);
});

test('external registration preserves an expired lease while bound inner work remains active', async (context) => {
  const { cacheDir, coordinator } = await makeFixture(context);
  const executionId = `execution-${'4'.repeat(32)}`;
  const lease = await acquireProjectExecutionLease(cacheDir, {
    executionId,
    owner: 'builtin-imagegen',
    state: 'prepared',
    phase: 'generation',
    label: 'expired lease with durable work',
    startedAt: '2026-08-10T00:00:00.000Z',
    expiresAt: '2026-08-10T00:05:00.000Z'
  });
  const pipelineLockPath = screenplayStoragePaths(cacheDir).pipelineLock;
  const inner = await acquirePipelineLock(pipelineLockPath, {
    kind: 'image_generation',
    key: '角色:CHR-001-S07',
    leaseMode: 'durable',
    executionId
  });
  let mutationCalls = 0;

  await assert.rejects(
    coordinator.withExternalAssetRegistrationAdmission('project-a', async () => {
      mutationCalls += 1;
    }),
    (error) => error.code === 'PROJECT_TASK_BUSY' && error.status === 409
  );

  assert.equal(mutationCalls, 0);
  assert.equal((await readProjectExecutionLease(cacheDir)).executionId, executionId);
  assert.equal((await readPipelineLock(pipelineLockPath)).token, inner.token);
  await releasePipelineLock(pipelineLockPath, { token: inner.token, executionId });
  await releaseProjectExecutionLease(cacheDir, {
    executionId,
    owner: lease.owner,
    token: lease.token
  });
});

test('external registration recovers a pending transaction before acquiring its guard', async (context) => {
  let recovered = false;
  const fixture = await makeFixture(context, {
    recoverTransaction: async (cacheDir) => {
      recovered = true;
      await rm(screenplayStoragePaths(cacheDir).transactionJournal, { force: true });
    }
  });
  const storage = screenplayStoragePaths(fixture.cacheDir);
  await writeFile(storage.transactionJournal, json({ sentinel: 'recoverable' }), 'utf8');
  let mutationCalls = 0;

  await fixture.coordinator.withExternalAssetRegistrationAdmission('project-a', async () => {
    mutationCalls += 1;
    assert.equal(recovered, true);
    assert.equal((await readPipelineLock(storage.operationLock)).kind,
      'external_asset_registration');
  });

  assert.equal(mutationCalls, 1);
  assert.equal(await readPipelineLock(storage.operationLock), null);
});

test('an expired prepared handoff is recoverable only when no inner state is active', async (context) => {
  const { cacheDir, coordinator } = await makeFixture(context);
  await acquireProjectExecutionLease(cacheDir, {
    executionId: `execution-${'d'.repeat(32)}`,
    owner: 'builtin-imagegen', state: 'prepared', phase: 'generation',
    label: '等待内置 ImageGen 接管', startedAt: '2026-08-10T00:00:00.000Z',
    expiresAt: '2026-08-10T00:05:00.000Z'
  });

  const replacementId = `execution-${'e'.repeat(32)}`;
  const replacement = await coordinator.beginBuiltinImagegen({
    projectId: 'project-a', executionId: replacementId
  });
  assert.equal((await readProjectExecutionLease(cacheDir)).executionId, replacementId);
  await coordinator.release(replacement);
});

test('transaction recovery runs after stale lease release and before a new claim', async (context) => {
  let cacheDir;
  const fixture = await makeFixture(context, {
    recoverTransaction: async (candidate) => {
      cacheDir = candidate;
      assert.equal(await readProjectExecutionLease(candidate), null);
    }
  });
  await acquireProjectExecutionLease(fixture.cacheDir, {
    executionId: `execution-${'f'.repeat(32)}`,
    owner: 'builtin-imagegen', state: 'prepared', phase: 'generation',
    label: 'stale handoff', startedAt: '2026-08-10T00:00:00.000Z',
    expiresAt: '2026-08-10T00:05:00.000Z'
  });

  const claimed = await fixture.coordinator.acquirePipelineTask({
    projectId: 'project-a', action: 'run-full-pipeline'
  });
  assert.equal(cacheDir, await realpath(fixture.cacheDir));
  await fixture.coordinator.release(claimed);
});

test('transaction recovery failures fail closed without creating a lease', async (context) => {
  const cases = [
    {
      name: 'live owner',
      error: new PipelineTransactionProtocolError('Pipeline transaction is still owned by a live process: test'),
      code: 'PROJECT_TASK_BUSY',
      status: 409
    },
    {
      name: 'unknown or damaged journal',
      error: new PipelineTransactionProtocolError('Pipeline transaction journal structure is invalid'),
      code: 'PROJECT_TRANSACTION_RECOVERY_FAILED',
      status: 503
    }
  ];
  for (const scenario of cases) {
    await context.test(scenario.name, async (subtest) => {
      const { cacheDir, coordinator } = await makeFixture(subtest, {
        recoverTransaction: async () => { throw scenario.error; }
      });
      await assert.rejects(
        coordinator.acquirePipelineTask({ projectId: 'project-a', action: 'run-full-pipeline' }),
        (error) => error.code === scenario.code && error.status === scenario.status
      );
      assert.equal(await readProjectExecutionLease(cacheDir), null);
    });
  }
});

test('transaction recovery rejects a cache root resolved outside the project', async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-execution-containment-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const projectRoot = path.join(root, 'project');
  const outsideCache = path.join(root, 'outside-cache');
  await Promise.all([
    mkdir(projectRoot, { recursive: true }),
    mkdir(outsideCache, { recursive: true })
  ]);
  let recoverCalls = 0;
  const coordinator = createProjectExecutionCoordinator({
    resolveProjectRoot: async () => projectRoot,
    resolveProjectCache: async () => outsideCache,
    recoverTransaction: async () => { recoverCalls += 1; }
  });

  await assert.rejects(
    coordinator.acquirePipelineTask({ projectId: 'project-a', action: 'run-full-pipeline' }),
    (error) => error.code === 'PROJECT_STATE_UNSAFE' && error.status === 409
  );
  assert.equal(recoverCalls, 0);
});

test('active progress and image locks fail closed without leaving an outer lease', async (context) => {
  const { cacheDir, coordinator } = await makeFixture(context);
  await writeFile(screenplayStoragePaths(cacheDir).imageProgress, json({
    version: 3,
    items: { '角色:A': { backend: 'builtin', transition: 'claim_pending' } }
  }), 'utf8');
  await assert.rejects(
    coordinator.acquirePipelineTask({ projectId: 'project-a', action: 'run-full-pipeline' }),
    (error) => error.code === 'PROJECT_TASK_BUSY'
  );
  assert.equal(await readProjectExecutionLease(cacheDir), null);

  await writeFile(screenplayStoragePaths(cacheDir).imageProgress, json({ version: 3, items: {} }), 'utf8');
  const lockPath = screenplayStoragePaths(cacheDir).pipelineLock;
  const lock = await acquirePipelineLock(lockPath, {
    kind: 'image_generation', key: '角色:A', leaseMode: 'durable'
  });
  await assert.rejects(
    coordinator.acquirePipelineTask({ projectId: 'project-a', action: 'run-full-pipeline' }),
    (error) => error.code === 'PROJECT_TASK_BUSY'
  );
  assert.equal(await readProjectExecutionLease(cacheDir), null);
  await releasePipelineLock(lockPath, { token: lock.token });
});

test('legacy analysis ownership cannot resume through pipeline tasks and server operations share the same gate', async (context) => {
  const { cacheDir, coordinator } = await makeFixture(context);
  const lockPath = screenplayStoragePaths(cacheDir).pipelineLock;
  const analysis = await acquirePipelineLock(lockPath, {
    kind: 'analysis_episode', key: 'episode:1', leaseMode: 'durable'
  });
  await assert.rejects(
    coordinator.acquirePipelineTask({ projectId: 'project-a', action: 'run-full-pipeline' }),
    (error) => error.code === 'PROJECT_TASK_BUSY'
  );
  await mkdir(path.dirname(screenplayStoragePaths(cacheDir).readingProgress), { recursive: true });
  await writeFile(screenplayStoragePaths(cacheDir).readingProgress, json({
    status: 'in_progress',
    currentEpisode: 1,
    currentSessionToken: analysis.token,
    discoveredEpisodes: [1],
    completedEpisodes: []
  }), 'utf8');
  await assert.rejects(
    coordinator.withProjectExecution('project-a', async () => {}),
    (error) => error.code === 'PROJECT_TASK_BUSY'
  );
  let deletionLease;
  await coordinator.withProjectDeletion('project-a', async () => {
    deletionLease = await readProjectExecutionLease(cacheDir);
  });
  assert.equal(deletionLease.owner, 'server-operation');
  assert.equal(deletionLease.action, 'delete-project');
  assert.equal(await readProjectExecutionLease(cacheDir), null);
  await assert.rejects(coordinator.acquirePipelineTask({
    projectId: 'project-a', action: 'build-builtin-queue'
  }), { code: 'PROJECT_TASK_BUSY' });
  await releasePipelineLock(lockPath, { token: analysis.token });
  const pipeline = await coordinator.acquirePipelineTask({ projectId: 'project-a', action: 'build-builtin-queue' });
  await coordinator.release(pipeline);

  const operationLockPath = screenplayStoragePaths(cacheDir).operationLock;
  const forgedResume = await acquirePipelineLock(operationLockPath, {
    kind: 'analysis_episode', key: 'EP1', leaseMode: 'durable'
  });
  await assert.rejects(
    coordinator.acquirePipelineTask({ projectId: 'project-a', action: 'run-full-pipeline' }),
    (error) => error.code === 'PROJECT_TASK_BUSY'
  );
  await releasePipelineLock(operationLockPath, { token: forgedResume.token });

  let observed;
  await coordinator.withProjectExecution('project-a', async () => {
    observed = await readProjectExecutionLease(cacheDir);
    await assert.rejects(
      coordinator.acquirePipelineTask({ projectId: 'project-a', action: 'split' }),
      (error) => error.code === 'PROJECT_TASK_BUSY'
    );
  });
  assert.equal(observed.owner, 'server-operation');
  assert.equal(await readProjectExecutionLease(cacheDir), null);
});

test('the dedicated API batch entry records a fixed generation lease for a new start', async (context) => {
  const { cacheDir, coordinator } = await makeFixture(context);
  let observed;
  await coordinator.withApiBatchExecution('project-a', 'directory_redraw', async () => {
    observed = await readProjectExecutionLease(cacheDir);
  });
  assert.equal(observed.owner, 'server-operation');
  assert.equal(observed.phase, 'generation');
  assert.equal(observed.action, 'desktop-api-batch:directory_redraw');
  assert.equal(await readProjectExecutionLease(cacheDir), null);
  assert.throws(
    () => coordinator.withApiBatchExecution('project-a', 'reference_redraw', async () => {}),
    /unsupported API batch operation/u
  );
});

test('only the dedicated API entry can resume an exactly matched durable batch', async (context) => {
  const { cacheDir, coordinator } = await makeFixture(context);
  const lockPath = screenplayStoragePaths(cacheDir).pipelineLock;
  const apiBatch = await acquirePipelineLock(lockPath, {
    kind: 'image_generation_batch',
    key: 'api_batch',
    leaseMode: 'durable',
    operation: 'generate'
  });
  await writeFile(screenplayStoragePaths(cacheDir).imageProgress, json({
    version: 3,
    items: { '角色:A': { backend: 'api', status: 'generating' } }
  }), 'utf8');
  await assert.rejects(
    coordinator.withProjectExecution('project-a', async () => {}, {
      action: 'desktop-api-batch:generate', apiBatchOperation: 'generate'
    }),
    (error) => error.code === 'PROJECT_TASK_BUSY'
  );
  await assert.rejects(
    coordinator.withApiBatchExecution('project-a', 'directory_redraw', async () => {}),
    (error) => error.code === 'PROJECT_TASK_BUSY'
  );

  let observed;
  await coordinator.withApiBatchExecution('project-a', 'generate', async () => {
    observed = await readProjectExecutionLease(cacheDir);
  });
  assert.equal(observed.owner, 'server-operation');
  assert.equal(observed.phase, 'generation');
  assert.equal(observed.action, 'desktop-api-batch:generate');
  await releasePipelineLock(lockPath, { token: apiBatch.token });

  const directoryBatch = await acquirePipelineLock(lockPath, {
    kind: 'image_generation_batch', key: 'directory_redraw', leaseMode: 'durable',
    operation: 'directory_redraw'
  });
  await coordinator.withApiBatchExecution('project-a', 'directory_redraw', async () => {
    observed = await readProjectExecutionLease(cacheDir);
  });
  assert.equal(observed.action, 'desktop-api-batch:directory_redraw');
  await releasePipelineLock(lockPath, { token: directoryBatch.token });
});

test('API batch recovery fails closed for mismatched or unsafe inner state', async (context) => {
  const cases = [
    { name: 'wrong key', lock: { key: 'directory_redraw' } },
    { name: 'wrong operation', lock: { operation: 'directory_redraw' } },
    { name: 'builtin generation', progress: { items: { asset: { backend: 'builtin', status: 'generating' } } } },
    { name: 'transition marker', progress: { items: { asset: { backend: 'api', status: 'generating', transition: 'claim_pending' } } } },
    { name: 'malformed progress', progress: { items: [] } },
    { name: 'operation lock', operationLock: true }
  ];
  for (const scenario of cases) {
    await context.test(scenario.name, async (subtest) => {
      const { cacheDir, coordinator } = await makeFixture(subtest);
      const lockPath = screenplayStoragePaths(cacheDir).pipelineLock;
      const mainLock = await acquirePipelineLock(lockPath, {
        kind: 'image_generation_batch', key: 'api_batch', leaseMode: 'durable',
        operation: 'generate', ...scenario.lock
      });
      await writeFile(screenplayStoragePaths(cacheDir).imageProgress, json(
        scenario.progress ?? { items: { asset: { backend: 'api', status: 'generating' } } }
      ), 'utf8');
      let operationLock = null;
      const operationLockPath = screenplayStoragePaths(cacheDir).operationLock;
      if (scenario.operationLock) {
        operationLock = await acquirePipelineLock(operationLockPath, {
          kind: 'server_operation', key: 'maintenance', leaseMode: 'durable'
        });
      }
      await assert.rejects(
        coordinator.withApiBatchExecution('project-a', 'generate', async () => {}),
        (error) => error.code === 'PROJECT_TASK_BUSY'
      );
      assert.equal(await readProjectExecutionLease(cacheDir), null);
      if (operationLock) await releasePipelineLock(operationLockPath, { token: operationLock.token });
      await releasePipelineLock(lockPath, { token: mainLock.token });
    });
  }
});
