import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  admitScreenplaySchedulerProject,
  beginScreenplaySchedulerOperation,
  completeScreenplaySchedulerOperation,
  readScreenplaySchedulerActivity,
  readScreenplaySchedulerState,
  withScreenplaySchedulerOwner
} from '../src/server/screenplay-pipeline/scheduler-state.mjs';

test('persistent scheduler activity remains visible while no project call is admitted yet', async (context) => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'ka-screenplay-scheduler-activity-'));
  context.after(() => rm(workspaceRoot, { recursive: true, force: true }));
  await admitScreenplaySchedulerProject(workspaceRoot, 'project-a');
  let releaseOwner;
  let ownerEntered;
  const gate = new Promise((resolve) => { releaseOwner = resolve; });
  const entered = new Promise((resolve) => { ownerEntered = resolve; });
  const running = withScreenplaySchedulerOwner(
    workspaceRoot,
    'scheduler-activity-operation',
    async () => {
      await beginScreenplaySchedulerOperation(workspaceRoot, {
        operationId: 'scheduler-activity-operation',
        projectId: 'project-a'
      });
      ownerEntered();
      await gate;
      await completeScreenplaySchedulerOperation(
        workspaceRoot,
        'scheduler-activity-operation',
        {
          operationId: 'scheduler-activity-operation',
          maximumActiveEpisodes: 0,
          maximumActiveMerges: 0
        }
      );
    }
  );
  await entered;

  assert.deepEqual(await readScreenplaySchedulerActivity(workspaceRoot, 'project-a'), {
    active: true,
    operationId: 'scheduler-activity-operation'
  });
  releaseOwner();
  await running;
  assert.deepEqual(await readScreenplaySchedulerActivity(workspaceRoot, 'project-a'), {
    active: false,
    operationId: null
  });
});

test('an orphaned global journal cannot make another project inherit the current owner', async (context) => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'ka-screenplay-scheduler-scope-'));
  context.after(() => rm(workspaceRoot, { recursive: true, force: true }));
  await admitScreenplaySchedulerProject(workspaceRoot, 'project-a');
  await admitScreenplaySchedulerProject(workspaceRoot, 'project-b');
  await beginScreenplaySchedulerOperation(workspaceRoot, {
    operationId: 'orphaned-global-scheduler',
    projectId: null
  });

  let releaseOwner;
  let ownerEntered;
  const gate = new Promise((resolve) => { releaseOwner = resolve; });
  const entered = new Promise((resolve) => { ownerEntered = resolve; });
  const running = withScreenplaySchedulerOwner(
    workspaceRoot,
    'current-project-b-scheduler',
    async () => {
      await beginScreenplaySchedulerOperation(workspaceRoot, {
        operationId: 'current-project-b-scheduler',
        projectId: 'project-b'
      });
      ownerEntered();
      await gate;
      await completeScreenplaySchedulerOperation(
        workspaceRoot,
        'current-project-b-scheduler',
        {
          operationId: 'current-project-b-scheduler',
          maximumActiveEpisodes: 0,
          maximumActiveMerges: 0
        }
      );
    }
  );
  await entered;

  assert.deepEqual(await readScreenplaySchedulerActivity(workspaceRoot, 'project-a'), {
    active: false,
    operationId: null
  });
  assert.deepEqual(await readScreenplaySchedulerActivity(workspaceRoot, 'project-b'), {
    active: true,
    operationId: 'current-project-b-scheduler'
  });
  assert.equal((await readScreenplaySchedulerState(workspaceRoot)).operations.some(
    ({ operationId }) => operationId === 'orphaned-global-scheduler'
  ), false);

  releaseOwner();
  await running;
});

test('starting replacement runs prunes every orphaned running scheduler journal', async (context) => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'ka-screenplay-scheduler-pruning-'));
  context.after(() => rm(workspaceRoot, { recursive: true, force: true }));

  for (const operationId of [
    'failed-scheduler-one',
    'failed-scheduler-two',
    'current-scheduler-three'
  ]) {
    await beginScreenplaySchedulerOperation(workspaceRoot, { operationId, projectId: null });
    const runningOperations = (await readScreenplaySchedulerState(workspaceRoot)).operations.filter(
      (entry) => entry.kind === 'run_scheduler' && entry.status === 'running'
    );
    assert.deepEqual(runningOperations.map((entry) => entry.operationId), [operationId]);
  }

  assert.deepEqual(
    await beginScreenplaySchedulerOperation(workspaceRoot, {
      operationId: 'current-scheduler-three',
      projectId: null
    }),
    { replayed: false, result: null }
  );
});
