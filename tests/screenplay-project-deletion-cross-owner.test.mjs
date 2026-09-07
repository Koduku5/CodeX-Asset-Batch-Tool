import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  acquirePipelineLock,
  releasePipelineLock
} from '../engine/scripts/lib/pipeline_runtime.mjs';
import { publishJsonExclusive } from '../engine/scripts/lib/pipeline-runtime/lock-protocol.mjs';
import { screenplayStoragePaths } from '../engine/scripts/lib/project-storage-layout.mjs';
import { createScreenplayPipelineSupervisor } from '../src/server/screenplay-pipeline-supervisor.mjs';
import { createSoftwareWorkspace } from '../src/server/software-workspace.mjs';
import { installScreenplayAgentPromptFixtures } from './fixtures/screenplay-agent-prompts.mjs';

const screenplay = [
  '第1集 跨 owner 删除屏障',
  '第1场 客厅',
  '林默走进客厅。'
].join('\n');

const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

const setupPeerSupervisors = async (context, suffix, deletionInterrupt) => {
  const root = await mkdtemp(join(tmpdir(), `ka-screenplay-delete-peer-${suffix}-`));
  context.after(() => rm(root, { recursive: true, force: true }));
  const engineRoot = join(root, 'engine');
  const softwareRoot = join(root, 'software');
  await installScreenplayAgentPromptFixtures(engineRoot);
  await writeFile(join(engineRoot, 'assets', 'catalog.json'), '{}\n', 'utf8');

  const producerWorkspace = createSoftwareWorkspace({ softwareRoot, engineRoot });
  const deletionWorkspace = createSoftwareWorkspace({ softwareRoot, engineRoot });
  assert.notEqual(producerWorkspace, deletionWorkspace);
  const producer = createScreenplayPipelineSupervisor({ workspace: producerWorkspace });
  const deletion = createScreenplayPipelineSupervisor({
    workspace: deletionWorkspace,
    interruptProjectTurns: deletionInterrupt
  });
  const created = await producer.createProject({
    displayName: `delete-peer-${suffix}`,
    screenplay: { filename: 'delete-peer.txt', buffer: Buffer.from(screenplay) }
  });
  await producer.start({ projectId: created.projectId });
  const project = await producerWorkspace.getProject(created.projectId);
  return { created, deletion, producer, project };
};

test('peer supervisor deletion waits for the producing owner admitted call to settle', async (context) => {
  let reportInterrupted;
  const interrupted = new Promise((resolve) => { reportInterrupted = resolve; });
  const fixture = await setupPeerSupervisors(context, 'call', async ({ retiredCalls }) => {
    reportInterrupted();
    return retiredCalls.map(() => ({
      status: 'interrupt_requested_before_identity', threadId: null, turnId: null
    }));
  });
  let releaseWork;
  const workGate = new Promise((resolve) => { releaseWork = resolve; });
  context.after(() => releaseWork());
  let reportStarted;
  const started = new Promise((resolve) => { reportStarted = resolve; });
  let workSettled = false;
  const running = fixture.producer.runAdmittedWork({
    projectId: fixture.created.projectId,
    kind: 'world',
    key: 'world-overview',
    operationId: 'cross-owner-world'
  }, async () => {
    reportStarted();
    await workGate;
  }).finally(() => { workSettled = true; });
  const runningOutcome = running.then(
    () => ({ code: null }),
    (error) => ({ code: error?.code ?? null })
  );
  await started;

  let deletionSettled = false;
  const deleting = fixture.deletion.coordinateProjectDeletion({
    projectId: fixture.created.projectId,
    operationId: 'cross-owner-delete'
  }).finally(() => { deletionSettled = true; });
  await interrupted;
  await delay(100);

  assert.equal(deletionSettled, false, 'deletion returned while the peer admitted call still ran');
  assert.equal(workSettled, false);
  releaseWork();
  await runningOutcome;
  assert.deepEqual(await deleting, { projectId: fixture.created.projectId, quiesced: true });
  assert.equal(workSettled, true);
});

test('peer deletion still waits when the producing owner already returned cancel', async (context) => {
  const fixture = await setupPeerSupervisors(context, 'cancel-first', async () => []);
  let releaseWork;
  const workGate = new Promise((resolve) => { releaseWork = resolve; });
  context.after(() => releaseWork());
  let reportStarted;
  const started = new Promise((resolve) => { reportStarted = resolve; });
  let workSettled = false;
  const running = fixture.producer.runAdmittedWork({
    projectId: fixture.created.projectId,
    kind: 'world',
    key: 'world-overview',
    operationId: 'cross-owner-cancel-first-world'
  }, async () => {
    reportStarted();
    await workGate;
  }).finally(() => { workSettled = true; });
  const runningOutcome = running.then(
    () => ({ code: null }),
    (error) => ({ code: error?.code ?? null })
  );
  await started;
  await fixture.producer.cancel({
    projectId: fixture.created.projectId,
    operationId: 'cross-owner-cancel-first'
  });

  let deletionSettled = false;
  const deleting = fixture.deletion.coordinateProjectDeletion({
    projectId: fixture.created.projectId,
    operationId: 'cross-owner-delete-after-cancel'
  }).finally(() => { deletionSettled = true; });
  await delay(100);
  const settledBeforeWork = deletionSettled;
  const workSettledBeforeRelease = workSettled;

  releaseWork();
  await runningOutcome;
  const deletionResult = await deleting;

  assert.equal(settledBeforeWork, false, 'cancel removed the peer deletion barrier before work drained');
  assert.equal(workSettledBeforeRelease, false);
  assert.deepEqual(deletionResult, { projectId: fixture.created.projectId, quiesced: true });
  assert.equal(workSettled, true);
});

test('peer supervisor deletion waits for both the admitted Excel call and main workbook lock', async (context) => {
  let reportInterrupted;
  const interrupted = new Promise((resolve) => { reportInterrupted = resolve; });
  const fixture = await setupPeerSupervisors(context, 'excel', async ({ retiredCalls }) => {
    reportInterrupted();
    return retiredCalls.map(() => ({
      status: 'interrupt_requested_before_identity', threadId: null, turnId: null
    }));
  });
  const pipelineLockPath = screenplayStoragePaths(
    join(fixture.project.projectRoot, 'cache', 'screenplay')
  ).pipelineLock;
  let releaseWorkbook;
  const workbookGate = new Promise((resolve) => { releaseWorkbook = resolve; });
  context.after(() => releaseWorkbook());
  let reportStarted;
  const started = new Promise((resolve) => { reportStarted = resolve; });
  let workbookReleased = false;
  let workSettled = false;
  const running = fixture.producer.runAdmittedWork({
    projectId: fixture.created.projectId,
    kind: 'excel',
    key: 'excel',
    operationId: 'cross-owner-excel'
  }, async () => {
    const lock = await acquirePipelineLock(pipelineLockPath, {
      kind: 'workbook_build', key: 'current-formal', leaseMode: 'transient'
    });
    reportStarted();
    try {
      await workbookGate;
    } finally {
      await releasePipelineLock(pipelineLockPath, { token: lock.token });
      workbookReleased = true;
    }
  }).finally(() => { workSettled = true; });
  const runningOutcome = running.then(
    () => ({ code: null }),
    (error) => ({ code: error?.code ?? null })
  );
  await started;

  let deletionSettled = false;
  const deleting = fixture.deletion.coordinateProjectDeletion({
    projectId: fixture.created.projectId,
    operationId: 'cross-owner-delete-excel'
  }).finally(() => { deletionSettled = true; });
  await interrupted;
  await delay(100);

  assert.equal(deletionSettled, false, 'deletion returned while the peer workbook owner still ran');
  assert.equal(workbookReleased, false);
  assert.equal(workSettled, false);
  releaseWorkbook();
  await runningOutcome;
  assert.deepEqual(await deleting, { projectId: fixture.created.projectId, quiesced: true });
  assert.equal(workbookReleased, true);
  assert.equal(workSettled, true);
});

test('peer supervisor deletion fails closed while an admission lock owner is unknown', async (context) => {
  let reportInterrupted;
  const interrupted = new Promise((resolve) => { reportInterrupted = resolve; });
  const fixture = await setupPeerSupervisors(context, 'unknown-owner', async () => {
    reportInterrupted();
    return [];
  });
  const paths = screenplayStoragePaths(join(fixture.project.projectRoot, 'cache', 'screenplay'));
  const lockPath = join(
    paths.screenplayRunCallLocks,
    '00000000-0000-4000-8000-000000000001.json'
  );
  const lock = await acquirePipelineLock(lockPath, {
    kind: 'screenplay_world_admission',
    key: 'world-overview',
    operationId: 'foreign-owner-world',
    leaseMode: 'transient'
  }, { checkTransaction: false });
  await writeFile(lockPath, `${JSON.stringify({
    ...lock,
    host: 'unreachable-foreign-host'
  }, null, 2)}\n`, 'utf8');
  let lockReleased = false;
  const releaseUnknownLock = async () => {
    if (lockReleased) return;
    await releasePipelineLock(lockPath, { token: lock.token });
    lockReleased = true;
  };
  context.after(releaseUnknownLock);

  let deletionSettled = false;
  const deleting = fixture.deletion.coordinateProjectDeletion({
    projectId: fixture.created.projectId,
    operationId: 'cross-owner-delete-unknown'
  }).finally(() => { deletionSettled = true; });
  await interrupted;
  await delay(100);

  assert.equal(deletionSettled, false, 'unknown lock ownership was treated as quiesced');
  await releaseUnknownLock();
  assert.deepEqual(await deleting, { projectId: fixture.created.projectId, quiesced: true });
});

test('peer supervisor deletion reaps crashed local admission publish and stale artifacts', async (context) => {
  const fixture = await setupPeerSupervisors(context, 'orphan-artifacts', async () => []);
  const paths = screenplayStoragePaths(join(fixture.project.projectRoot, 'cache', 'screenplay'));
  const lockName = '00000000-0000-4000-8000-000000000002.json';
  const orphanMetadata = {
    protocolVersion: 2,
    token: '00000000-0000-4000-8000-000000000003',
    processId: process.pid,
    processStartTime: '2000-01-01T00:00:00.000Z',
    host: hostname(),
    createdAt: '2000-01-01T00:00:00.000Z',
    updatedAt: '2000-01-01T00:00:00.000Z',
    kind: 'screenplay_world_admission',
    key: 'world-overview',
    operationId: 'crashed-local-owner-world',
    leaseMode: 'transient'
  };
  const publishArtifact = join(
    paths.screenplayRunCallLocks,
    `${lockName}.publish-${process.pid}-00000000-0000-4000-8000-000000000004.tmp`
  );
  const staleArtifact = join(
    paths.screenplayRunCallLocks,
    `${lockName}.stale.${orphanMetadata.token}.00000000-0000-4000-8000-000000000005`
  );
  await mkdir(paths.screenplayRunCallLocks, { recursive: true });
  await writeFile(publishArtifact, `${JSON.stringify(orphanMetadata, null, 2)}\n`, 'utf8');
  await writeFile(staleArtifact, `${JSON.stringify(orphanMetadata, null, 2)}\n`, 'utf8');

  const deleting = fixture.deletion.coordinateProjectDeletion({
    projectId: fixture.created.projectId,
    operationId: 'cross-owner-delete-orphan-artifacts'
  });
  // This checks eventual quiescence, not a 250 ms performance budget. Windows
  // process-identity probes and filesystem work also compete with other tests.
  let deadline;
  const outcome = await Promise.race([
    deleting.then(() => 'settled'),
    new Promise((resolve) => { deadline = setTimeout(() => resolve('blocked'), 10_000); })
  ]).finally(() => clearTimeout(deadline));
  if (outcome === 'blocked') {
    await rm(publishArtifact, { force: true });
    await rm(staleArtifact, { force: true });
    await deleting;
  }

  assert.equal(outcome, 'settled', 'crashed local admission artifacts blocked deletion forever');
  const remaining = await readdir(paths.screenplayRunCallLocks);
  assert.equal(remaining.some((name) => name.startsWith(lockName)), false,
    'deletion returned without reclaiming the crashed admission artifacts');
});

test('peer supervisor deletion never reaps a live admission publisher candidate', async (context) => {
  const fixture = await setupPeerSupervisors(context, 'live-publisher', async () => []);
  const paths = screenplayStoragePaths(join(fixture.project.projectRoot, 'cache', 'screenplay'));
  const lockName = '00000000-0000-4000-8000-000000000006.json';
  const lockPath = join(paths.screenplayRunCallLocks, lockName);
  const liveLock = await acquirePipelineLock(lockPath, {
    kind: 'screenplay_world_admission',
    key: 'world-overview',
    operationId: 'live-local-owner-world',
    leaseMode: 'transient'
  }, { checkTransaction: false });
  await releasePipelineLock(lockPath, { token: liveLock.token });
  let releasePublication;
  const publicationGate = new Promise((resolve) => { releasePublication = resolve; });
  let reportCandidateReady;
  const candidateReady = new Promise((resolve) => { reportCandidateReady = resolve; });
  const publication = publishJsonExclusive(lockPath, liveLock, {
    beforePublish: async () => {
      reportCandidateReady();
      await publicationGate;
    }
  });
  await candidateReady;
  let deletionSettled = false;
  const deleting = fixture.deletion.coordinateProjectDeletion({
    projectId: fixture.created.projectId,
    operationId: 'cross-owner-delete-live-publisher'
  }).finally(() => { deletionSettled = true; });
  await delay(100);

  assert.equal(deletionSettled, false, 'live publisher candidate was reaped as an orphan');
  releasePublication();
  await publication;
  await releasePipelineLock(lockPath, { token: liveLock.token });
  assert.deepEqual(await deleting, { projectId: fixture.created.projectId, quiesced: true });
});
