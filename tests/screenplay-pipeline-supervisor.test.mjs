import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  currentScreenplayStoragePaths,
  projectOwnerPath
} from '../engine/scripts/lib/project-storage-layout.mjs';
import { createScreenplayPipelineSupervisor } from '../src/server/screenplay-pipeline-supervisor.mjs';
import {
  EPISODE_CANDIDATE_CATEGORIES,
  jsonSha256,
  legacyEpisodeCandidateOutputSchemaV2
} from '../src/server/screenplay-pipeline/episode-candidate-schema.mjs';
import { readMergeBlocks } from '../src/server/screenplay-pipeline/first-merge-block-state.mjs';
import { acquireProjectMergeClaim } from '../src/server/screenplay-pipeline/merge-lock-execution.mjs';
import {
  recordScreenplayCancelInterruptions,
  requestScreenplayCancel
} from '../src/server/screenplay-pipeline/run-control.mjs';
import { readScreenplayPipelineState } from '../src/server/screenplay-pipeline/state-store.mjs';
import {
  acquirePipelineLock,
  readPipelineLock,
  releasePipelineLock
} from '../engine/scripts/lib/pipeline-runtime/lock-protocol.mjs';
import {
  admitScreenplaySchedulerProject,
  configureEpisodeTicketLimit,
  screenplaySchedulerStatePaths,
  withScreenplayPoolCapacity
} from '../src/server/screenplay-pipeline/scheduler-state.mjs';
import { createSoftwareWorkspace } from '../src/server/software-workspace.mjs';
import { createAppServerNotificationRouter } from '../src/server/codex-app-server/notification-router.mjs';
import { installScreenplayAgentPromptFixtures } from './fixtures/screenplay-agent-prompts.mjs';

const MAX_NORMALIZED_SCREENPLAY_BYTES = 5 * 1024 * 1024;

const screenplayEpisodes = (count) => Array.from({ length: count }, (_, index) => [
  `第${index + 1}集 剧集${index + 1}`,
  `第${index + 1}场 场景${index + 1}`,
  `角色${index + 1}走进场景。`
].join('\n')).join('\n');

const screenplayWithNormalizedByteLength = (byteLength) => {
  const required = '第一集 起点\n第1场 客厅\n';
  return `${required}${'a'.repeat(byteLength - Buffer.byteLength(required))}`;
};

const runPython = (argumentsList) => new Promise((resolve, reject) => {
  const child = process.platform === 'win32'
    ? spawn('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
      join(process.cwd(), 'engine', 'scripts', 'commands', 'python.ps1'),
      ...argumentsList
    ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    : spawn(process.env.KA_PYTHON_RUNTIME ?? 'python3', argumentsList, {
      stdio: ['ignore', 'pipe', 'pipe']
    });
  const stderr = [];
  child.stderr.on('data', (chunk) => stderr.push(Buffer.from(chunk)));
  child.once('error', reject);
  child.once('close', (code, signal) => {
    if (code === 0 && !signal) resolve();
    else reject(new Error(Buffer.concat(stderr).toString('utf8') || `python exited with ${signal ?? code}`));
  });
});

const writeStoredDocxBody = async (docxPath, normalizedByteLength, { leadingBom = false } = {}) => {
  await runPython([
    '-c',
    [
      'from docx import Document',
      'import os, sys, zipfile',
      "prefix = '第一集 真实DOCX\\n第1场 客厅\\n'",
      "body = ('\\ufeff' if sys.argv[3] == 'bom' else '') + prefix + ('a' * (int(sys.argv[2]) - len(prefix.encode('utf-8'))))",
      'document = Document()',
      'document.add_paragraph(body)',
      'document.save(sys.argv[1])',
      "temporary = sys.argv[1] + '.stored'",
      "source = zipfile.ZipFile(sys.argv[1], 'r')",
      "target = zipfile.ZipFile(temporary, 'w', compression=zipfile.ZIP_STORED)",
      '[target.writestr(item.filename, source.read(item.filename)) for item in source.infolist()]',
      'source.close()',
      'target.close()',
      'os.replace(temporary, sys.argv[1])'
    ].join(';'),
    docxPath,
    String(normalizedByteLength),
    leadingBom ? 'bom' : 'plain'
  ]);
};

const createFixture = async (context, {
  extractDocxText, runEpisodeSession, runCategoryTurn, reconcileCategoryTurn, categoryAttemptIdentity,
  runMergeTurn, partitionMaybeFault, mergeMaybeFault, interruptProjectTurns,
  reconcileExcelCompletion
} = {}) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-screenplay-pipeline-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const engineRoot = join(root, 'engine');
  const softwareRoot = join(root, 'software');
  await installScreenplayAgentPromptFixtures(engineRoot);
  await writeFile(join(engineRoot, 'assets', 'catalog.json'), '{}\n', 'utf8');
  const workspace = createSoftwareWorkspace({ softwareRoot, engineRoot });
  const controlledRunCategoryTurn = runCategoryTurn && (async (invocation) => {
    const identity = categoryAttemptIdentity?.(invocation) ?? {
      threadId: `${invocation.category}-thread-${invocation.attempt}`,
      turnId: `${invocation.category}-turn-${invocation.attempt}`
    };
    await invocation.recordAttemptIdentity(identity);
    try {
      const response = await runCategoryTurn(invocation);
      return response && typeof response === 'object' && !Array.isArray(response)
        ? { ...identity, ...response }
        : response;
    } catch (error) {
      if (error && typeof error === 'object') {
        if (error.threadId === undefined) error.threadId = identity.threadId;
        if (error.turnId === undefined) error.turnId = identity.turnId;
      }
      throw error;
    }
  });
  const supervisor = createScreenplayPipelineSupervisor({
    workspace,
    clock: () => new Date('2026-08-30T01:02:03.000Z'),
    ...(extractDocxText ? { extractDocxText } : {}),
    ...(runEpisodeSession ? { runEpisodeSession } : {}),
    ...(controlledRunCategoryTurn ? { runCategoryTurn: controlledRunCategoryTurn } : {}),
    ...(reconcileCategoryTurn ? { reconcileCategoryTurn } : {}),
    ...(interruptProjectTurns ? { interruptProjectTurns } : {}),
    ...(reconcileExcelCompletion ? { reconcileExcelCompletion } : {}),
    ...(runMergeTurn ? { runMergeTurn } : {}),
    ...(mergeMaybeFault ? { mergeMaybeFault } : {}),
    ...(partitionMaybeFault ? { partitionMaybeFault } : {})
  });
  return { root, engineRoot, softwareRoot, workspace, supervisor };
};

test('episode and merge work share one twelve-session capacity boundary', async (context) => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'ka-screenplay-shared-capacity-'));
  context.after(() => rm(workspaceRoot, { recursive: true, force: true }));
  const projects = Array.from({ length: 13 }, (_, index) => `project-${index + 1}`);
  await Promise.all(projects.map((projectId) => (
    admitScreenplaySchedulerProject(workspaceRoot, projectId)
  )));
  let releaseFirstWave;
  let reportFirstWave;
  const firstWave = new Promise((resolve) => { releaseFirstWave = resolve; });
  const firstWaveStarted = new Promise((resolve) => { reportFirstWave = resolve; });
  let started = 0;
  const active = projects.slice(0, 12).map((projectId, index) => (
    withScreenplayPoolCapacity(workspaceRoot, {
      pool: index === 11 ? 'world' : index === 10 ? 'production_note' : 'episode',
      projectId,
      operationId: `shared-agent-${index + 1}`
    }, async () => {
      started += 1;
      if (started === 12) reportFirstWave();
      await firstWave;
    })
  ));
  await firstWaveStarted;
  let mergeStarted = false;
  const merge = withScreenplayPoolCapacity(workspaceRoot, {
    pool: 'merge', projectId: projects[12], operationId: 'shared-merge-13'
  }, async () => { mergeStarted = true; });

  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(mergeStarted, false);
  releaseFirstWave();
  await Promise.all([...active, merge]);
  assert.equal(mergeStarted, true);
});

test('a waiting project receives the next shared slot before a large project requeues', async (context) => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'ka-screenplay-fair-capacity-'));
  context.after(() => rm(workspaceRoot, { recursive: true, force: true }));
  await admitScreenplaySchedulerProject(workspaceRoot, 'large-project');
  await admitScreenplaySchedulerProject(workspaceRoot, 'small-project');
  await configureEpisodeTicketLimit(workspaceRoot, {
    projectId: 'large-project', limit: 12, operationId: 'large-limit-twelve'
  });
  let releaseOne;
  let releaseRest;
  let started = 0;
  const oneRelease = new Promise((resolve) => { releaseOne = resolve; });
  const restRelease = new Promise((resolve) => { releaseRest = resolve; });
  context.after(() => {
    releaseOne();
    releaseRest();
  });
  let firstWaveReady;
  const firstWave = new Promise((resolve) => { firstWaveReady = resolve; });
  const active = Array.from({ length: 12 }, (_, index) => withScreenplayPoolCapacity(
    workspaceRoot,
    { pool: 'production_note', projectId: 'large-project', operationId: `large-active-${index}` },
    async () => {
      started += 1;
      if (started === 12) firstWaveReady();
      if (index === 0) await oneRelease;
      else await restRelease;
    }
  ));
  await firstWave;
  let largeRequeued = false;
  let smallStarted = false;
  const largeWaiter = withScreenplayPoolCapacity(workspaceRoot, {
    pool: 'production_note', projectId: 'large-project', operationId: 'large-requeued'
  }, async () => { largeRequeued = true; });
  const smallWaiter = withScreenplayPoolCapacity(workspaceRoot, {
    pool: 'production_note', projectId: 'small-project', operationId: 'small-first-grant'
  }, async () => { smallStarted = true; });

  const waiterDirectory = screenplaySchedulerStatePaths(workspaceRoot).capacityWaiters;
  const countPublishedWaiters = async () => readdir(waiterDirectory).then((entries) => (
    entries.filter((name) => /^waiter-[a-f0-9]{32}\.lock\.json$/u.test(name)).length
  ), () => 0);
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const waiterCount = await countPublishedWaiters();
    if (waiterCount === 2) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(await countPublishedWaiters(), 2);

  releaseOne();
  for (let attempt = 0; attempt < 100 && !smallStarted && !largeRequeued; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(smallStarted, true);
  assert.equal(largeRequeued, false);

  releaseRest();
  await Promise.all([...active, largeWaiter, smallWaiter]);
});

test('a saturated episode waiter cannot hide a runnable merge from the same project', async (context) => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'ka-screenplay-runnable-waiter-'));
  context.after(() => rm(workspaceRoot, { recursive: true, force: true }));
  await admitScreenplaySchedulerProject(workspaceRoot, 'mixed-project');
  await configureEpisodeTicketLimit(workspaceRoot, {
    projectId: 'mixed-project', limit: 1, operationId: 'mixed-limit-one'
  });
  let releaseActive;
  let activeStarted;
  const activeGate = new Promise((resolve) => { releaseActive = resolve; });
  const activeEntered = new Promise((resolve) => { activeStarted = resolve; });
  const active = withScreenplayPoolCapacity(workspaceRoot, {
    pool: 'episode', projectId: 'mixed-project', operationId: 'mixed-active-episode'
  }, async () => {
    activeStarted();
    await activeGate;
  });
  await activeEntered;

  let blockedEpisodeStarted = false;
  const blockedEpisode = withScreenplayPoolCapacity(workspaceRoot, {
    pool: 'episode', projectId: 'mixed-project', operationId: 'mixed-blocked-episode'
  }, async () => { blockedEpisodeStarted = true; });
  let mergeStarted;
  const mergeEntered = new Promise((resolve) => { mergeStarted = resolve; });
  const merge = withScreenplayPoolCapacity(workspaceRoot, {
    pool: 'merge', projectId: 'mixed-project', operationId: 'mixed-runnable-merge'
  }, async () => { mergeStarted(); });

  const mergeStartedPromptly = await Promise.race([
    mergeEntered.then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), 500))
  ]);
  const blockedEpisodeStartedEarly = blockedEpisodeStarted;
  releaseActive();
  await Promise.all([active, blockedEpisode, merge]);
  assert.equal(mergeStartedPromptly, true);
  assert.equal(blockedEpisodeStartedEarly, false);
  assert.equal(blockedEpisodeStarted, true);
});

test('capacity waiting is interrupted by run authorization instead of a fixed timeout', async (context) => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'ka-screenplay-interruptible-wait-'));
  context.after(() => rm(workspaceRoot, { recursive: true, force: true }));
  const projects = Array.from({ length: 13 }, (_, index) => `interrupt-project-${index + 1}`);
  await Promise.all(projects.map((projectId) => admitScreenplaySchedulerProject(
    workspaceRoot, projectId
  )));
  let releaseActive;
  let activeCount = 0;
  let allActive;
  const activeGate = new Promise((resolve) => { releaseActive = resolve; });
  const activeEntered = new Promise((resolve) => { allActive = resolve; });
  const active = projects.slice(0, 12).map((projectId, index) => (
    withScreenplayPoolCapacity(workspaceRoot, {
      pool: 'episode', projectId, operationId: `interrupt-active-${index + 1}`
    }, async () => {
      activeCount += 1;
      if (activeCount === 12) allActive();
      await activeGate;
    })
  ));
  await activeEntered;
  let authorizationChecks = 0;
  const waiting = withScreenplayPoolCapacity(workspaceRoot, {
    pool: 'episode',
    projectId: projects[12],
    operationId: 'interrupt-waiter',
    authorizeWait: async () => {
      authorizationChecks += 1;
      if (authorizationChecks >= 2) {
        const error = new Error('剧本 run 已取消');
        error.code = 'SCREENPLAY_RUN_CANCELLED';
        throw error;
      }
    }
  }, async () => 'must-not-run');

  const waitOutcome = await Promise.race([
    waiting.then(
      (value) => ({ status: 'fulfilled', value }),
      (error) => ({ status: 'rejected', code: error?.code })
    ),
    new Promise((resolve) => setTimeout(() => resolve({ status: 'timed_out' }), 500))
  ]);
  releaseActive();
  await Promise.all(active);
  await waiting.catch(() => undefined);
  assert.deepEqual(waitOutcome, { status: 'rejected', code: 'SCREENPLAY_RUN_CANCELLED' });
  assert.ok(authorizationChecks >= 2);
});

test('capacity owner classification is bounded and never holds the scheduler mutation lock', async (context) => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'ka-screenplay-owner-classification-'));
  context.after(() => rm(workspaceRoot, { recursive: true, force: true }));
  await admitScreenplaySchedulerProject(workspaceRoot, 'classification-project');
  await admitScreenplaySchedulerProject(workspaceRoot, 'configuration-project');
  let reportClassification;
  const classificationEntered = new Promise((resolve) => { reportClassification = resolve; });
  const capacity = withScreenplayPoolCapacity(workspaceRoot, {
    pool: 'episode',
    projectId: 'classification-project',
    operationId: 'bounded-owner-classification',
    ownerClassificationTimeoutMs: 500,
    classifyOwner: async () => {
      reportClassification();
      return new Promise(() => {});
    }
  }, async () => 'capacity-acquired');
  await classificationEntered;

  const configuration = configureEpisodeTicketLimit(workspaceRoot, {
    projectId: 'configuration-project',
    limit: 2,
    operationId: 'configure-during-owner-classification'
  });
  const mutationWasIndependent = await Promise.race([
    configuration.then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), 250))
  ]);

  assert.equal(mutationWasIndependent, true);
  assert.equal(await capacity, 'capacity-acquired');
});

test('scheduler mutation waits past the former ten-second ceiling and then succeeds', {
  timeout: 20_000
}, async (context) => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'ka-screenplay-long-mutation-wait-'));
  context.after(() => rm(workspaceRoot, { recursive: true, force: true }));
  await admitScreenplaySchedulerProject(workspaceRoot, 'long-wait-project');
  const target = screenplaySchedulerStatePaths(workspaceRoot).mutationLock;
  const held = await acquirePipelineLock(target, {
    kind: 'screenplay_scheduler_state_test_hold',
    key: 'global',
    leaseMode: 'transient'
  }, { checkTransaction: false, recoverStale: false });
  const waiting = withScreenplayPoolCapacity(workspaceRoot, {
    pool: 'episode',
    projectId: 'long-wait-project',
    operationId: 'long-mutation-wait'
  }, async () => 'acquired-after-wait');
  let releaseTimer;
  const delayedRelease = new Promise((resolve, reject) => {
    releaseTimer = setTimeout(() => {
      releasePipelineLock(target, { token: held.token }).then(resolve, reject);
    }, 10_500);
  });
  context.after(() => clearTimeout(releaseTimer));

  const [result] = await Promise.all([waiting, delayedRelease]);
  assert.equal(result, 'acquired-after-wait');
});

test('episode ticket limits default to three and persist the inclusive 1..12 project bounds', async (context) => {
  const fixture = await createFixture(context);
  const projects = [];
  for (const [displayName, limit] of [['调度默认并发', null], ['调度最小并发', 1], ['调度最大并发', 12]]) {
    const created = await fixture.supervisor.createProject({
      displayName,
      screenplay: { filename: 'one-episode.txt', buffer: Buffer.from(screenplayEpisodes(1)) }
    });
    await fixture.supervisor.start({ projectId: created.projectId });
    if (limit !== null) {
      await fixture.supervisor.configureEpisodeTickets({
        projectId: created.projectId,
        limit,
        operationId: `configure-${limit}`
      });
    }
    projects.push([created.projectId, limit ?? 3]);
  }

  const restarted = createScreenplayPipelineSupervisor({ workspace: fixture.workspace });
  const status = await restarted.getSchedulerStatus();

  assert.deepEqual(
    status.projects.map(({ projectId, episodeTicketLimit }) => [projectId, episodeTicketLimit]),
    projects
  );
  await assert.rejects(fixture.supervisor.configureEpisodeTickets({
    projectId: projects[0][0], limit: 0, operationId: 'configure-zero'
  }), { code: 'INVALID_EPISODE_TICKET_LIMIT' });
  await assert.rejects(fixture.supervisor.configureEpisodeTickets({
    projectId: projects[0][0], limit: 13, operationId: 'configure-thirteen'
  }), { code: 'INVALID_EPISODE_TICKET_LIMIT' });
});

test('global scheduler prunes cancelled projects, skips paused projects, and still runs eligible work', async (context) => {
  const callsByFingerprint = new Map();
  const fixture = await createFixture(context, {
    runCategoryTurn: async (invocation) => {
      callsByFingerprint.set(
        invocation.sourceFingerprint,
        (callsByFingerprint.get(invocation.sourceFingerprint) ?? 0) + 1
      );
      return {
        output: {
          episodeIndex: invocation.episodeIndex,
          category: invocation.category,
          sourceFingerprint: invocation.sourceFingerprint,
          candidates: []
        },
        toolCalls: []
      };
    },
    runMergeTurn: async () => ({ operations: [] })
  });
  const projects = [];
  for (const name of ['调度已取消项目', '调度已暂停项目', '调度活动项目']) {
    const created = await fixture.supervisor.createProject({
      displayName: name,
      screenplay: { filename: `${name}.txt`, buffer: Buffer.from(screenplayEpisodes(1)) }
    });
    const started = await fixture.supervisor.start({ projectId: created.projectId });
    projects.push({ ...created, sourceFingerprint: started.sourceFingerprint });
  }
  await fixture.supervisor.cancel({
    projectId: projects[0].projectId,
    operationId: 'cancel-stale-scheduler-project'
  });
  await fixture.supervisor.pause({
    projectId: projects[1].projectId,
    operationId: 'pause-stale-scheduler-project'
  });

  const result = await fixture.supervisor.runScheduler({
    operationId: 'run-with-ineligible-projects'
  });

  assert.equal(result.maximumActiveEpisodes, 1);
  assert.equal(callsByFingerprint.get(projects[0].sourceFingerprint) ?? 0, 0);
  assert.equal(callsByFingerprint.get(projects[1].sourceFingerprint) ?? 0, 0);
  assert.equal(callsByFingerprint.get(projects[2].sourceFingerprint), 5);
  const schedulerStatus = await fixture.supervisor.getSchedulerStatus();
  assert.equal(schedulerStatus.projects.some(({ projectId }) => (
    projectId === projects[0].projectId
  )), false);
  assert.equal(schedulerStatus.projects.some(({ projectId }) => (
    projectId === projects[1].projectId
  )), true);
});

test('pausing one active scheduler project does not stop another ready project', async (context) => {
  let releasePausedProject;
  let reportPausedProjectStarted;
  const pausedProjectGate = new Promise((resolve) => { releasePausedProject = resolve; });
  const pausedProjectStarted = new Promise((resolve) => { reportPausedProjectStarted = resolve; });
  const projectByFingerprint = new Map();
  const calls = new Map();
  let pausedProjectId = null;
  const fixture = await createFixture(context, {
    runCategoryTurn: async (invocation) => {
      const projectId = projectByFingerprint.get(invocation.sourceFingerprint);
      const key = `${projectId}:${invocation.episodeIndex}`;
      calls.set(key, (calls.get(key) ?? 0) + 1);
      if (projectId === pausedProjectId) {
        reportPausedProjectStarted();
        await pausedProjectGate;
      }
      return {
        output: {
          episodeIndex: invocation.episodeIndex,
          category: invocation.category,
          sourceFingerprint: invocation.sourceFingerprint,
          candidates: []
        },
        toolCalls: []
      };
    },
    runMergeTurn: async () => ({ operations: [] })
  });
  const pausedProject = await fixture.supervisor.createProject({
    displayName: '调度活动暂停隔离',
    screenplay: { filename: 'paused.txt', buffer: Buffer.from(screenplayEpisodes(2)) }
  });
  pausedProjectId = pausedProject.projectId;
  const pausedStatus = await fixture.supervisor.start({ projectId: pausedProject.projectId });
  projectByFingerprint.set(pausedStatus.sourceFingerprint, pausedProject.projectId);
  await fixture.supervisor.configureEpisodeTickets({
    projectId: pausedProject.projectId,
    limit: 1,
    operationId: 'configure-active-pause-one'
  });
  const continuingProject = await fixture.supervisor.createProject({
    displayName: '调度活动继续项目',
    screenplay: { filename: 'continuing.txt', buffer: Buffer.from(screenplayEpisodes(1)) }
  });
  const continuingStatus = await fixture.supervisor.start({ projectId: continuingProject.projectId });
  projectByFingerprint.set(continuingStatus.sourceFingerprint, continuingProject.projectId);

  const scheduling = fixture.supervisor.runScheduler({ operationId: 'active-pause-isolation' });
  await pausedProjectStarted;
  await fixture.supervisor.pause({
    projectId: pausedProject.projectId,
    operationId: 'pause-active-scheduler-project'
  });
  releasePausedProject();
  const result = await scheduling;

  assert.ok(result.maximumActiveEpisodes >= 1);
  assert.equal(calls.get(`${continuingProject.projectId}:1`), 5);
  assert.equal(calls.get(`${pausedProject.projectId}:2`) ?? 0, 0);
  assert.equal((await fixture.supervisor.getStatus({
    projectId: pausedProject.projectId
  })).run.lifecycle, 'paused');
});

test('cancelling one active scheduler project does not stop another ready project', async (context) => {
  let releaseCancelledProject;
  let reportCancelledProjectStarted;
  const cancelledProjectGate = new Promise((resolve) => { releaseCancelledProject = resolve; });
  const cancelledProjectStarted = new Promise((resolve) => {
    reportCancelledProjectStarted = resolve;
  });
  const projectByFingerprint = new Map();
  const calls = new Map();
  let cancelledProjectId = null;
  const fixture = await createFixture(context, {
    interruptProjectTurns: async ({ retiredCalls }) => {
      releaseCancelledProject();
      return retiredCalls.map(() => ({
        status: 'interrupt_requested_before_identity', threadId: null, turnId: null
      }));
    },
    runCategoryTurn: async (invocation) => {
      const projectId = projectByFingerprint.get(invocation.sourceFingerprint);
      const key = `${projectId}:${invocation.episodeIndex}`;
      calls.set(key, (calls.get(key) ?? 0) + 1);
      if (projectId === cancelledProjectId) {
        reportCancelledProjectStarted();
        await cancelledProjectGate;
      }
      return {
        output: {
          episodeIndex: invocation.episodeIndex,
          category: invocation.category,
          sourceFingerprint: invocation.sourceFingerprint,
          candidates: []
        },
        toolCalls: []
      };
    },
    runMergeTurn: async () => ({ operations: [] })
  });
  const cancelledProject = await fixture.supervisor.createProject({
    displayName: '调度活动取消隔离',
    screenplay: { filename: 'cancelled.txt', buffer: Buffer.from(screenplayEpisodes(2)) }
  });
  cancelledProjectId = cancelledProject.projectId;
  const cancelledStatus = await fixture.supervisor.start({ projectId: cancelledProject.projectId });
  projectByFingerprint.set(cancelledStatus.sourceFingerprint, cancelledProject.projectId);
  await fixture.supervisor.configureEpisodeTickets({
    projectId: cancelledProject.projectId,
    limit: 1,
    operationId: 'configure-active-cancel-one'
  });
  const continuingProject = await fixture.supervisor.createProject({
    displayName: '调度取消后继续项目',
    screenplay: { filename: 'continuing.txt', buffer: Buffer.from(screenplayEpisodes(1)) }
  });
  const continuingStatus = await fixture.supervisor.start({ projectId: continuingProject.projectId });
  projectByFingerprint.set(continuingStatus.sourceFingerprint, continuingProject.projectId);

  const scheduling = fixture.supervisor.runScheduler({ operationId: 'active-cancel-isolation' });
  await cancelledProjectStarted;
  await fixture.supervisor.cancel({
    projectId: cancelledProject.projectId,
    operationId: 'cancel-active-scheduler-project'
  });
  const result = await scheduling;

  assert.ok(result.maximumActiveEpisodes >= 1);
  assert.equal(calls.get(`${continuingProject.projectId}:1`), 5);
  assert.equal(calls.get(`${cancelledProject.projectId}:2`) ?? 0, 0);
  assert.equal((await fixture.supervisor.getStatus({
    projectId: cancelledProject.projectId
  })).run.lifecycle, 'cancelled');
  assert.equal((await fixture.supervisor.getSchedulerStatus()).projects.some(({ projectId }) => (
    projectId === cancelledProject.projectId
  )), false);
});

test('the global episode pool caps a 12-ticket by five-turn soak without losing durable outcomes', async (context) => {
  const notificationRouter = createAppServerNotificationRouter({ maxQueuedNotifications: 128 });
  context.after(() => notificationRouter.close());
  const completionRoutes = new Set();
  notificationRouter.subscribe('turn/completed', (_notification, route) => {
    completionRoutes.add(`${route.threadId}:${route.turnId}`);
  });
  let releaseFirstWave;
  const firstWave = new Promise((resolve) => { releaseFirstWave = resolve; });
  const startedEpisodes = new Set();
  const activeEpisodes = new Set();
  const activeCategories = new Map();
  let maximumActiveEpisodes = 0;
  let notificationCount = 0;
  const fixture = await createFixture(context, {
    runCategoryTurn: async (invocation) => {
      notificationCount += 1;
      startedEpisodes.add(invocation.episodeIndex);
      activeEpisodes.add(invocation.episodeIndex);
      activeCategories.set(
        invocation.episodeIndex,
        (activeCategories.get(invocation.episodeIndex) ?? 0) + 1
      );
      maximumActiveEpisodes = Math.max(maximumActiveEpisodes, activeEpisodes.size);
      if (startedEpisodes.size === 12) releaseFirstWave();
      await firstWave;
      const remaining = activeCategories.get(invocation.episodeIndex) - 1;
      activeCategories.set(invocation.episodeIndex, remaining);
      if (remaining === 0) activeEpisodes.delete(invocation.episodeIndex);
      await notificationRouter.route({
        method: 'turn/completed',
        params: {
          threadId: `episode-${invocation.episodeIndex}-${invocation.category}`,
          turnId: `attempt-${invocation.attempt}`
        }
      });
      return {
        output: {
          episodeIndex: invocation.episodeIndex,
          category: invocation.category,
          sourceFingerprint: invocation.sourceFingerprint,
          candidates: []
        },
        toolCalls: []
      };
    },
    runMergeTurn: async () => ({ operations: [] })
  });
  const created = await fixture.supervisor.createProject({
    displayName: '十二乘五受控浸泡',
    screenplay: { filename: 'fifteen-episodes.txt', buffer: Buffer.from(screenplayEpisodes(15)) }
  });
  await fixture.supervisor.start({ projectId: created.projectId });
  await fixture.supervisor.configureEpisodeTickets({
    projectId: created.projectId, limit: 12, operationId: 'configure-soak-twelve'
  });

  const scheduled = await fixture.supervisor.runScheduler({ operationId: 'run-soak-twelve' });
  const status = await fixture.supervisor.getStatus({ projectId: created.projectId });
  await notificationRouter.whenIdle();

  assert.equal(scheduled.maximumActiveEpisodes, 12);
  assert.equal(maximumActiveEpisodes, 12);
  assert.equal(notificationCount, 75);
  assert.equal(completionRoutes.size, 75);
  assert.equal(notificationRouter.queuedCount, 0);
  assert.equal(status.episodeExtractions.length, 15);
  assert.ok(status.episodeExtractions.every(({ status: episodeStatus }) => episodeStatus === 'succeeded'));
  assert.equal(status.episodeExtractions.flatMap(({ checkpoints }) => checkpoints).length, 75);
});

test('shared capacity runs ready merges fairly without a separate four-slot ceiling', async (context) => {
  const projectByFingerprint = new Map();
  const fixture = await createFixture(context, {
    runCategoryTurn: async (invocation) => ({
      output: {
        episodeIndex: invocation.episodeIndex,
        category: invocation.category,
        sourceFingerprint: invocation.sourceFingerprint,
        candidates: []
      },
      toolCalls: []
    })
  });
  const projects = [];
  for (let index = 1; index <= 5; index += 1) {
    const created = await fixture.supervisor.createProject({
      displayName: `归并公平项目${index}`,
      screenplay: {
        filename: `project-${index}.txt`,
        buffer: Buffer.from(`${screenplayEpisodes(7)}\n项目标识${index}`)
      }
    });
    const started = await fixture.supervisor.start({ projectId: created.projectId });
    projectByFingerprint.set(started.sourceFingerprint, created.projectId);
    projects.push(created.projectId);
    for (let episodeIndex = 1; episodeIndex <= 7; episodeIndex += 1) {
      await fixture.supervisor.extractEpisode({
        projectId: created.projectId,
        episodeIndex,
        operationId: `prepare-${index}-${episodeIndex}`
      });
    }
  }
  let releaseFirstWave;
  const firstWave = new Promise((resolve) => { releaseFirstWave = resolve; });
  const activeProjects = new Set();
  const callOrder = [];
  let maximumActiveMerges = 0;
  const scheduler = createScreenplayPipelineSupervisor({
    workspace: fixture.workspace,
    runMergeTurn: async (invocation) => {
      const projectId = projectByFingerprint.get(invocation.sourceFingerprint);
      assert.ok(projectId);
      assert.equal(activeProjects.has(projectId), false, 'one project entered two active merges');
      activeProjects.add(projectId);
      callOrder.push({ projectId, blockId: invocation.blockId });
      maximumActiveMerges = Math.max(maximumActiveMerges, activeProjects.size);
      if (activeProjects.size === 5) releaseFirstWave();
      await firstWave;
      activeProjects.delete(projectId);
      return { operations: [] };
    }
  });

  const result = await scheduler.runScheduler({ operationId: 'run-five-project-merges' });

  assert.equal(result.maximumActiveMerges, 5);
  assert.equal(maximumActiveMerges, 5);
  assert.equal(callOrder.length, 10);
  assert.deepEqual(new Set(callOrder.slice(0, 5).map(({ projectId }) => projectId)), new Set(projects));
  assert.ok(callOrder.slice(0, 5).every(({ blockId }) => blockId === 'block-001'));
  assert.ok(callOrder.slice(5).every(({ blockId }) => blockId === 'block-002'));
});

test('oldest-ready merge order survives an admission order in the opposite direction', async (context) => {
  const projectByFingerprint = new Map();
  const fixture = await createFixture(context, {
    runCategoryTurn: async (invocation) => ({
      output: {
        episodeIndex: invocation.episodeIndex,
        category: invocation.category,
        sourceFingerprint: invocation.sourceFingerprint,
        candidates: []
      },
      toolCalls: []
    })
  });
  const admittedFirst = await fixture.supervisor.createProject({
    displayName: '先admission后ready',
    screenplay: { filename: 'first.txt', buffer: Buffer.from(`${screenplayEpisodes(1)}\n项目A`) }
  });
  const firstStatus = await fixture.supervisor.start({ projectId: admittedFirst.projectId });
  projectByFingerprint.set(firstStatus.sourceFingerprint, admittedFirst.projectId);
  const readyFirst = await fixture.supervisor.createProject({
    displayName: '后admission先ready',
    screenplay: { filename: 'second.txt', buffer: Buffer.from(`${screenplayEpisodes(1)}\n项目B`) }
  });
  const secondStatus = await fixture.supervisor.start({ projectId: readyFirst.projectId });
  projectByFingerprint.set(secondStatus.sourceFingerprint, readyFirst.projectId);
  await fixture.supervisor.extractEpisode({
    projectId: readyFirst.projectId, episodeIndex: 1, operationId: 'ready-second-project-first'
  });
  await fixture.supervisor.extractEpisode({
    projectId: admittedFirst.projectId, episodeIndex: 1, operationId: 'ready-first-project-second'
  });
  const mergeOrder = [];
  const scheduler = createScreenplayPipelineSupervisor({
    workspace: fixture.workspace,
    runMergeTurn: async (invocation) => {
      mergeOrder.push(projectByFingerprint.get(invocation.sourceFingerprint));
      return { operations: [] };
    }
  });

  await scheduler.runScheduler({ operationId: 'run-persisted-oldest-ready' });

  assert.deepEqual(mergeOrder, [readyFirst.projectId, admittedFirst.projectId]);
});

test('a ready merge overlaps a successor episode while shared capacity still has room', {
  timeout: 30_000
}, async (context) => {
  let releaseEpisode;
  let reportEpisodeStarted;
  let reportMergeStarted;
  const episodeRelease = new Promise((resolve) => { releaseEpisode = resolve; });
  const episodeStarted = new Promise((resolve) => { reportEpisodeStarted = resolve; });
  const mergeStarted = new Promise((resolve) => { reportMergeStarted = resolve; });
  const mergedBlocks = [];
  const fixture = await createFixture(context, {
    runCategoryTurn: async (invocation) => {
      if (invocation.episodeIndex === 7) {
        reportEpisodeStarted();
        await episodeRelease;
      }
      return {
        output: {
          episodeIndex: invocation.episodeIndex,
          category: invocation.category,
          sourceFingerprint: invocation.sourceFingerprint,
          candidates: []
        },
        toolCalls: []
      };
    },
    runMergeTurn: async (invocation) => {
      mergedBlocks.push(invocation.blockId);
      reportMergeStarted();
      return { operations: [] };
    }
  });
  const created = await fixture.supervisor.createProject({
    displayName: '提取归并独立容量池',
    screenplay: { filename: 'seven-episodes.txt', buffer: Buffer.from(screenplayEpisodes(7)) }
  });
  await fixture.supervisor.start({ projectId: created.projectId });
  for (let episodeIndex = 1; episodeIndex <= 6; episodeIndex += 1) {
    await fixture.supervisor.extractEpisode({
      projectId: created.projectId,
      episodeIndex,
      operationId: `prepare-overlap-${episodeIndex}`
    });
  }

  const scheduling = fixture.supervisor.runScheduler({ operationId: 'run-overlapping-pools' });
  await episodeStarted;
  await mergeStarted;
  releaseEpisode();
  const result = await scheduling;

  assert.equal(result.maximumActiveEpisodes, 1);
  assert.equal(result.maximumActiveMerges, 1);
  assert.deepEqual(mergedBlocks, ['block-001', 'block-002']);
});

test('episode grants advance ready projects fairly before a large project may borrow spare capacity', {
  timeout: 30_000
}, async (context) => {
  let releaseFirstWave;
  const firstWaveRelease = new Promise((resolve) => { releaseFirstWave = resolve; });
  let reportFirstWave;
  const firstWaveEntered = new Promise((resolve) => { reportFirstWave = resolve; });
  const projectByFingerprint = new Map();
  const firstWaveTickets = new Set();
  let firstWaveSnapshot = null;
  const fixture = await createFixture(context, {
    runCategoryTurn: async () => {
      throw new Error('session-level fairness fixture must own category dispatch');
    },
    runEpisodeSession: async (invocation) => {
      const projectId = projectByFingerprint.get(invocation.sourceFingerprint);
      const ticket = `${projectId}:${invocation.episodeIndex}`;
      firstWaveTickets.add(ticket);
      if (firstWaveTickets.size === 12 && firstWaveSnapshot === null) {
        firstWaveSnapshot = new Set(firstWaveTickets);
        reportFirstWave();
      }
      await firstWaveRelease;
      return EPISODE_CANDIDATE_CATEGORIES.map(() => 'paused');
    },
    runMergeTurn: async () => ({ operations: [] })
  });
  const large = await fixture.supervisor.createProject({
    displayName: 'episode公平大项目',
    screenplay: { filename: 'large.txt', buffer: Buffer.from(screenplayEpisodes(20)) }
  });
  const largeStatus = await fixture.supervisor.start({ projectId: large.projectId });
  projectByFingerprint.set(largeStatus.sourceFingerprint, large.projectId);
  await fixture.supervisor.configureEpisodeTickets({
    projectId: large.projectId, limit: 12, operationId: 'configure-large-twelve'
  });
  const small = await fixture.supervisor.createProject({
    displayName: 'episode公平小项目',
    screenplay: { filename: 'small.txt', buffer: Buffer.from(screenplayEpisodes(2)) }
  });
  const smallStatus = await fixture.supervisor.start({ projectId: small.projectId });
  projectByFingerprint.set(smallStatus.sourceFingerprint, small.projectId);

  const scheduling = fixture.supervisor.runScheduler({ operationId: 'run-fair-episode-projects' });
  await firstWaveEntered;
  await Promise.all([
    fixture.supervisor.pause({
      projectId: large.projectId,
      operationId: 'pause-fair-large-after-first-wave'
    }),
    fixture.supervisor.pause({
      projectId: small.projectId,
      operationId: 'pause-fair-small-after-first-wave'
    })
  ]);
  releaseFirstWave();
  const result = await scheduling;

  assert.equal(firstWaveSnapshot.size, 12);
  assert.equal(result.maximumActiveEpisodes, 12);
  assert.ok(firstWaveSnapshot.has(`${small.projectId}:1`));
  assert.ok(firstWaveSnapshot.has(`${small.projectId}:2`));
  const schedulerStatus = await fixture.supervisor.getSchedulerStatus();
  assert.equal(
    schedulerStatus.projects.find(({ projectId }) => projectId === small.projectId).episodeTicketLimit,
    3
  );
});

test('scheduler operation replay survives restart and conflicts with a differently bound operation', async (context) => {
  let categoryCalls = 0;
  const fixture = await createFixture(context, {
    runCategoryTurn: async (invocation) => {
      categoryCalls += 1;
      return {
        output: {
          episodeIndex: invocation.episodeIndex,
          category: invocation.category,
          sourceFingerprint: invocation.sourceFingerprint,
          candidates: []
        },
        toolCalls: []
      };
    },
    runMergeTurn: async () => ({ operations: [] })
  });
  const created = await fixture.supervisor.createProject({
    displayName: 'scheduler operation重放',
    screenplay: { filename: 'one.txt', buffer: Buffer.from(screenplayEpisodes(1)) }
  });
  await fixture.supervisor.start({ projectId: created.projectId });

  const completed = await fixture.supervisor.runScheduler({
    projectId: created.projectId,
    operationId: 'scheduler-replay'
  });
  const restarted = createScreenplayPipelineSupervisor({ workspace: fixture.workspace });
  const replayed = await restarted.runScheduler({
    projectId: created.projectId,
    operationId: 'scheduler-replay'
  });

  assert.deepEqual(replayed, completed);
  assert.equal(categoryCalls, 5);
  await assert.rejects(restarted.runScheduler({
    projectId: 'other-project',
    operationId: 'scheduler-replay'
  }), { code: 'SCREENPLAY_SCHEDULER_OPERATION_CONFLICT' });
  await restarted.configureEpisodeTickets({
    projectId: created.projectId, limit: 1, operationId: 'shared-scheduler-operation'
  });
  await assert.rejects(
    restarted.runScheduler({ operationId: 'shared-scheduler-operation' }),
    { code: 'SCREENPLAY_SCHEDULER_OPERATION_CONFLICT' }
  );
});

test('concurrent scheduler instances never duplicate an episode claim', async (context) => {
  let releaseTurns;
  let reportTurnStarted;
  const turnsRelease = new Promise((resolve) => { releaseTurns = resolve; });
  const turnStarted = new Promise((resolve) => { reportTurnStarted = resolve; });
  let categoryCalls = 0;
  const fixture = await createFixture(context, {
    runCategoryTurn: async (invocation) => {
      categoryCalls += 1;
      reportTurnStarted();
      await turnsRelease;
      return {
        output: {
          episodeIndex: invocation.episodeIndex,
          category: invocation.category,
          sourceFingerprint: invocation.sourceFingerprint,
          candidates: []
        },
        toolCalls: []
      };
    },
    runMergeTurn: async () => ({ operations: [] })
  });
  const created = await fixture.supervisor.createProject({
    displayName: '并发scheduler单一claim',
    screenplay: { filename: 'one.txt', buffer: Buffer.from(screenplayEpisodes(1)) }
  });
  await fixture.supervisor.start({ projectId: created.projectId });
  const peer = createScreenplayPipelineSupervisor({
    workspace: fixture.workspace,
    runCategoryTurn: async () => { throw new Error('peer must not enter Agent'); },
    runMergeTurn: async () => ({ operations: [] })
  });

  const owner = fixture.supervisor.runScheduler({ operationId: 'scheduler-owner' });
  await turnStarted;
  await assert.rejects(
    peer.runScheduler({ operationId: 'scheduler-peer' }),
    { code: 'SCREENPLAY_SCHEDULER_BUSY' }
  );
  releaseTurns();
  await owner;

  assert.equal(categoryCalls, 5);
  const status = await fixture.supervisor.getStatus({ projectId: created.projectId });
  assert.equal(status.episodeExtractions.length, 1);
  assert.equal(status.episodeExtractions[0].checkpoints.length, 5);
});

test('direct episode calls share the global 12-ticket capacity authority', async (context) => {
  let releaseTurns;
  let reportTwelveStarted;
  const turnsRelease = new Promise((resolve) => { releaseTurns = resolve; });
  const twelveStarted = new Promise((resolve) => { reportTwelveStarted = resolve; });
  const startedFingerprints = new Set();
  let categoryCalls = 0;
  const fixture = await createFixture(context, {
    runCategoryTurn: async (invocation) => {
      categoryCalls += 1;
      startedFingerprints.add(invocation.sourceFingerprint);
      if (startedFingerprints.size === 12) reportTwelveStarted();
      await turnsRelease;
      return {
        output: {
          episodeIndex: invocation.episodeIndex,
          category: invocation.category,
          sourceFingerprint: invocation.sourceFingerprint,
          candidates: []
        },
        toolCalls: []
      };
    }
  });
  const projects = [];
  for (let index = 1; index <= 13; index += 1) {
    projects.push(await fixture.supervisor.createProject({
      displayName: `direct episode容量${index}`,
      screenplay: {
        filename: `direct-${index}.txt`,
        buffer: Buffer.from(`${screenplayEpisodes(1)}\n项目${index}`)
      }
    }));
  }

  const extractions = projects.map(({ projectId }, offset) => fixture.supervisor.extractEpisode({
    projectId,
    episodeIndex: 1,
    operationId: `direct-capacity-${offset + 1}`
  }));
  await twelveStarted;
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(startedFingerprints.size, 12);
  releaseTurns();
  await Promise.all(extractions);

  assert.equal(startedFingerprints.size, 13);
  assert.equal(categoryCalls, 65);
});

test('direct merge calls share the global capacity authority without a four-turn ceiling', async (context) => {
  const projectByFingerprint = new Map();
  const fixture = await createFixture(context, {
    runCategoryTurn: async (invocation) => ({
      output: {
        episodeIndex: invocation.episodeIndex,
        category: invocation.category,
        sourceFingerprint: invocation.sourceFingerprint,
        candidates: []
      },
      toolCalls: []
    })
  });
  const ready = [];
  for (let index = 1; index <= 5; index += 1) {
    const created = await fixture.supervisor.createProject({
      displayName: `direct merge容量${index}`,
      screenplay: {
        filename: `merge-${index}.txt`,
        buffer: Buffer.from(`${screenplayEpisodes(1)}\n项目${index}`)
      }
    });
    await fixture.supervisor.extractEpisode({
      projectId: created.projectId,
      episodeIndex: 1,
      operationId: `prepare-direct-merge-${index}`
    });
    const status = await fixture.supervisor.getStatus({ projectId: created.projectId });
    projectByFingerprint.set(status.sourceFingerprint, created.projectId);
    ready.push({ projectId: created.projectId, block: status.mergeBlocks[0] });
  }
  let releaseMerges;
  let reportFiveStarted;
  const mergesRelease = new Promise((resolve) => { releaseMerges = resolve; });
  const fiveStarted = new Promise((resolve) => { reportFiveStarted = resolve; });
  const activeProjects = new Set();
  let mergeCalls = 0;
  let maximumActive = 0;
  const peer = createScreenplayPipelineSupervisor({
    workspace: fixture.workspace,
    runMergeTurn: async (invocation) => {
      mergeCalls += 1;
      activeProjects.add(projectByFingerprint.get(invocation.sourceFingerprint));
      maximumActive = Math.max(maximumActive, activeProjects.size);
      if (activeProjects.size === 5) reportFiveStarted();
      await mergesRelease;
      activeProjects.delete(projectByFingerprint.get(invocation.sourceFingerprint));
      return { operations: [] };
    }
  });

  const merges = ready.map(({ projectId, block }, offset) => peer.merge({
    projectId,
    blockId: block.blockId,
    operationId: `direct-merge-capacity-${offset + 1}`,
    expectedPredecessor: block.predecessor,
    expectedRunFence: block.runFence
  }));
  await fiveStarted;
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(mergeCalls, 5);
  releaseMerges();
  await Promise.all(merges);

  assert.equal(mergeCalls, 5);
  assert.equal(maximumActive, 5);
});

test('a failed scheduler run releases global capacity and resumes its operation after restart', async (context) => {
  const fixture = await createFixture(context, {
    runCategoryTurn: async (invocation) => ({
      output: {
        episodeIndex: invocation.episodeIndex,
        category: invocation.category,
        sourceFingerprint: invocation.sourceFingerprint,
        candidates: []
      },
      toolCalls: []
    })
  });
  const created = await fixture.supervisor.createProject({
    displayName: 'scheduler异常释放容量',
    screenplay: { filename: 'one.txt', buffer: Buffer.from(screenplayEpisodes(1)) }
  });
  await fixture.supervisor.start({ projectId: created.projectId });
  await fixture.supervisor.extractEpisode({
    projectId: created.projectId, episodeIndex: 1, operationId: 'prepare-blocked-merge'
  });
  const failing = createScreenplayPipelineSupervisor({
    workspace: fixture.workspace,
    runMergeTurn: async () => { throw new Error('controlled merge failure'); }
  });

  await assert.rejects(
    failing.runScheduler({ operationId: 'scheduler-resume-after-failure' }),
    { code: 'MERGE_BLOCK_BLOCKED' }
  );
  const restarted = createScreenplayPipelineSupervisor({ workspace: fixture.workspace });
  const resumed = await restarted.runScheduler({ operationId: 'scheduler-resume-after-failure' });

  assert.deepEqual(resumed, {
    operationId: 'scheduler-resume-after-failure',
    maximumActiveEpisodes: 0,
    maximumActiveMerges: 0
  });
  assert.deepEqual(
    await restarted.runScheduler({ operationId: 'scheduler-resume-after-failure' }),
    resumed
  );
});

test('a failed merge drains every active peer before releasing scheduler ownership', async (context) => {
  const projectByFingerprint = new Map();
  const fixture = await createFixture(context, {
    runCategoryTurn: async (invocation) => ({
      output: {
        episodeIndex: invocation.episodeIndex,
        category: invocation.category,
        sourceFingerprint: invocation.sourceFingerprint,
        candidates: []
      },
      toolCalls: []
    })
  });
  const projects = [];
  for (let index = 1; index <= 4; index += 1) {
    const created = await fixture.supervisor.createProject({
      displayName: `merge异常drain${index}`,
      screenplay: {
        filename: `drain-${index}.txt`,
        buffer: Buffer.from(`${screenplayEpisodes(1)}\n项目${index}`)
      }
    });
    await fixture.supervisor.extractEpisode({
      projectId: created.projectId,
      episodeIndex: 1,
      operationId: `prepare-drain-${index}`
    });
    const status = await fixture.supervisor.getStatus({ projectId: created.projectId });
    projectByFingerprint.set(status.sourceFingerprint, created.projectId);
    projects.push(created.projectId);
  }
  const failingProject = projects[0];
  let releasePeers;
  let reportPeersStarted;
  const peersRelease = new Promise((resolve) => { releasePeers = resolve; });
  const peersStarted = new Promise((resolve) => { reportPeersStarted = resolve; });
  const activePeers = new Set();
  const scheduler = createScreenplayPipelineSupervisor({
    workspace: fixture.workspace,
    runMergeTurn: async (invocation) => {
      const projectId = projectByFingerprint.get(invocation.sourceFingerprint);
      if (projectId === failingProject) throw new Error('controlled first-project failure');
      activePeers.add(projectId);
      if (activePeers.size === 3) reportPeersStarted();
      await peersRelease;
      activePeers.delete(projectId);
      return { operations: [] };
    }
  });
  const peer = createScreenplayPipelineSupervisor({ workspace: fixture.workspace });
  let settled = false;
  const running = scheduler.runScheduler({ operationId: 'drain-active-merge-peers' })
    .finally(() => { settled = true; });

  await peersStarted;
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(settled, false);
  await assert.rejects(
    peer.runScheduler({ operationId: 'must-wait-for-drain' }),
    { code: 'SCREENPLAY_SCHEDULER_BUSY' }
  );
  releasePeers();
  await assert.rejects(running, { code: 'MERGE_BLOCK_BLOCKED' });

  const restarted = await peer.runScheduler({ operationId: 'drain-active-merge-peers' });
  assert.equal(restarted.maximumActiveMerges, 0);
});

test('run start preserves the public block-001 contract for internal episodes 1-6', async (context) => {
  const fixture = await createFixture(context);
  assert.equal(typeof fixture.supervisor.merge, 'function');
  assert.equal(typeof fixture.supervisor.mergeFirstBlock, 'function');
  assert.equal(Object.hasOwn(fixture.supervisor, 'mergeBlock'), false);
  const created = await fixture.supervisor.createProject({
    displayName: '首个六集归并块',
    screenplay: { filename: 'seven-episodes.txt', buffer: Buffer.from(screenplayEpisodes(7)) }
  });

  const frozen = await fixture.supervisor.start({ projectId: created.projectId });

  assert.deepEqual(frozen.mergeBlocks[0], {
    blockId: 'block-001',
    members: [1, 2, 3, 4, 5, 6],
    failedMembers: [],
    predecessor: null,
    runFence: {
      runId: `screenplay-run-${frozen.sourceFingerprint.slice(0, 16)}`,
      executionId: frozen.mergeBlocks?.[0]?.runFence.executionId,
      fenceEpoch: 1
    },
    rules: {
      version: 'screenplay-first-block-merge-v1',
      fingerprint: frozen.mergeBlocks?.[0]?.rules.fingerprint
    },
    candidateReceiptHashes: [],
    partitionRevision: null,
    partitionHash: null,
    status: 'collecting_members'
  });
  assert.deepEqual(frozen.mergeBlocks[1].members, [7]);
  assert.match(frozen.mergeBlocks[0].runFence.executionId, /^execution-[a-f0-9]{32}$/u);
  assert.match(frozen.mergeBlocks[0].rules.fingerprint, /^[a-f0-9]{64}$/u);
});

test('run start freezes every six-episode merge block without padding the final block', async (context) => {
  const fixture = await createFixture(context);
  const created = await fixture.supervisor.createProject({
    displayName: '十三集固定归并计划',
    screenplay: { filename: 'thirteen-episodes.txt', buffer: Buffer.from(screenplayEpisodes(13)) }
  });

  const frozen = await fixture.supervisor.start({ projectId: created.projectId });
  const restarted = createScreenplayPipelineSupervisor({ workspace: fixture.workspace });
  const restored = await restarted.getStatus({ projectId: created.projectId });

  assert.deepEqual(frozen.mergeBlocks.map(({ blockId, members, status }) => ({
    blockId, members, status
  })), [{
    blockId: 'block-001', members: [1, 2, 3, 4, 5, 6], status: 'collecting_members'
  }, {
    blockId: 'block-002', members: [7, 8, 9, 10, 11, 12], status: 'collecting_members'
  }, {
    blockId: 'block-003', members: [13], status: 'collecting_members'
  }]);
  assert.deepEqual(restored.mergeBlocks, frozen.mergeBlocks);
});

test('public status fails closed when a successor block run fence is tampered independently', async (context) => {
  const fixture = await createFixture(context);
  const created = await fixture.supervisor.createProject({
    displayName: '后继归并块围栏篡改',
    screenplay: { filename: 'seven-episodes.txt', buffer: Buffer.from(screenplayEpisodes(7)) }
  });
  await fixture.supervisor.start({ projectId: created.projectId });
  const project = await fixture.workspace.getProject(created.projectId);
  const storage = currentScreenplayStoragePaths(projectOwnerPath(project.projectRoot, 'screenplay'));
  const blockPath = join(storage.coreferenceMergeBlocks, 'block-002.json');
  const block = JSON.parse(await readFile(blockPath, 'utf8'));
  block.runFence.executionId = `execution-${'f'.repeat(32)}`;
  await writeFile(blockPath, `${JSON.stringify(block, null, 2)}\n`, 'utf8');

  await assert.rejects(fixture.supervisor.getStatus({
    projectId: created.projectId
  }), { code: 'MERGE_BLOCK_STATE_INVALID' });
});

test('a screenplay shorter than six episodes freezes every actual member across restart', async (context) => {
  const fixture = await createFixture(context);
  const created = await fixture.supervisor.createProject({
    displayName: '不足六集归并块',
    screenplay: { filename: 'four-episodes.txt', buffer: Buffer.from(screenplayEpisodes(4)) }
  });

  const frozen = await fixture.supervisor.start({ projectId: created.projectId });
  const restarted = createScreenplayPipelineSupervisor({ workspace: fixture.workspace });

  assert.deepEqual((await restarted.getStatus({ projectId: created.projectId })).mergeBlocks, [
    { ...frozen.mergeBlocks[0], members: [1, 2, 3, 4] }
  ]);
});

test('a confirmed failed member stays in its fixed block and a completed successor waits for predecessor', async (context) => {
  const fixture = await createFixture(context, {
    runCategoryTurn: async (invocation) => {
      const output = {
        episodeIndex: invocation.episodeIndex,
        category: invocation.category,
        sourceFingerprint: invocation.sourceFingerprint,
        candidates: []
      };
      if (invocation.episodeIndex === 6 && invocation.category === 'props') {
        output.candidatez = [];
        delete output.candidates;
      }
      return { output, toolCalls: [] };
    }
  });
  const created = await fixture.supervisor.createProject({
    displayName: '失败成员不补位',
    screenplay: { filename: 'seven-episodes.txt', buffer: Buffer.from(screenplayEpisodes(7)) }
  });
  await fixture.supervisor.start({ projectId: created.projectId });
  for (let episodeIndex = 1; episodeIndex <= 7; episodeIndex += 1) {
    await fixture.supervisor.extractEpisode({
      projectId: created.projectId,
      episodeIndex,
      operationId: `extract-fixed-member-${episodeIndex}`
    });
  }
  await fixture.supervisor.resolveEpisodeFailure({
    projectId: created.projectId,
    episodeIndex: 6,
    operationId: 'confirm-fixed-failed-member',
    disposition: 'continue_with_successful_episodes'
  });

  const status = await fixture.supervisor.getStatus({ projectId: created.projectId });

  assert.deepEqual(status.mergeBlocks.map((block) => ({
    blockId: block.blockId,
    members: block.members,
    failedMembers: block.failedMembers,
    predecessorBlockId: block.predecessorBlockId ?? null,
    status: block.status
  })), [{
    blockId: 'block-001',
    members: [1, 2, 3, 4, 5, 6],
    failedMembers: [6],
    predecessorBlockId: null,
    status: 'ready'
  }, {
    blockId: 'block-002',
    members: [7],
    failedMembers: [],
    predecessorBlockId: 'block-001',
    status: 'waiting_predecessor'
  }]);
});

test('block-001 merge overlaps block-002 extraction through the public Supervisor seam', async (context) => {
  let releaseMerge;
  let markMergeStarted;
  const mergeStarted = new Promise((resolve) => { markMergeStarted = resolve; });
  const mergeCanFinish = new Promise((resolve) => { releaseMerge = resolve; });
  const fixture = await createFixture(context, {
    runCategoryTurn: async (invocation) => ({
      output: {
        episodeIndex: invocation.episodeIndex,
        category: invocation.category,
        sourceFingerprint: invocation.sourceFingerprint,
        candidates: []
      },
      toolCalls: []
    }),
    runMergeTurn: async () => {
      markMergeStarted();
      await mergeCanFinish;
      return { operations: [] };
    }
  });
  const created = await fixture.supervisor.createProject({
    displayName: '流式归并提取重叠',
    screenplay: { filename: 'seven-episodes.txt', buffer: Buffer.from(screenplayEpisodes(7)) }
  });
  const frozen = await fixture.supervisor.start({ projectId: created.projectId });
  for (let episodeIndex = 1; episodeIndex <= 6; episodeIndex += 1) {
    await fixture.supervisor.extractEpisode({
      projectId: created.projectId,
      episodeIndex,
      operationId: `extract-overlap-${episodeIndex}`
    });
  }

  const merging = fixture.supervisor.mergeFirstBlock({
    projectId: created.projectId,
    operationId: 'merge-overlap-block-001',
    expectedPredecessor: null,
    expectedRunFence: frozen.mergeBlocks[0].runFence
  });
  await mergeStarted;
  const extracted = await fixture.supervisor.extractEpisode({
    projectId: created.projectId,
    episodeIndex: 7,
    operationId: 'extract-overlap-7'
  });

  assert.equal(extracted.status, 'succeeded');
  assert.equal((await fixture.supervisor.getStatus({
    projectId: created.projectId
  })).episodeExtractions.find(({ episodeIndex }) => episodeIndex === 7).status, 'succeeded');
  releaseMerge();
  assert.equal((await merging).status, 'committed');
});

test('successor merge binds the persisted predecessor revision and extends the immutable partition chain', async (context) => {
  const mergeInvocations = [];
  const fixture = await createFixture(context, {
    runCategoryTurn: async (invocation) => ({
      output: {
        episodeIndex: invocation.episodeIndex,
        category: invocation.category,
        sourceFingerprint: invocation.sourceFingerprint,
        candidates: []
      },
      toolCalls: []
    }),
    runMergeTurn: async (invocation) => {
      mergeInvocations.push(structuredClone(invocation));
      return { operations: [] };
    }
  });
  const created = await fixture.supervisor.createProject({
    displayName: '不可变分区前序链',
    screenplay: { filename: 'seven-episodes.txt', buffer: Buffer.from(screenplayEpisodes(7)) }
  });
  const frozen = await fixture.supervisor.start({ projectId: created.projectId });
  for (let episodeIndex = 1; episodeIndex <= 7; episodeIndex += 1) {
    await fixture.supervisor.extractEpisode({
      projectId: created.projectId,
      episodeIndex,
      operationId: `extract-chain-${episodeIndex}`
    });
  }
  const first = await fixture.supervisor.mergeFirstBlock({
    projectId: created.projectId,
    operationId: 'merge-chain-block-001',
    expectedPredecessor: null,
    expectedRunFence: frozen.mergeBlocks[0].runFence
  });
  const predecessor = {
    revisionId: first.partitionRevision,
    partitionHash: first.partitionHash
  };

  const second = await fixture.supervisor.merge({
    projectId: created.projectId,
    blockId: 'block-002',
    operationId: 'merge-chain-block-002',
    expectedPredecessor: predecessor,
    expectedRunFence: frozen.mergeBlocks[1].runFence
  });
  const replayed = await fixture.supervisor.merge({
    projectId: created.projectId,
    blockId: 'block-002',
    operationId: 'merge-chain-block-002',
    expectedPredecessor: predecessor,
    expectedRunFence: frozen.mergeBlocks[1].runFence
  });
  await assert.rejects(fixture.supervisor.merge({
    projectId: created.projectId,
    blockId: 'block-002',
    operationId: 'merge-chain-block-002-conflict',
    expectedPredecessor: predecessor,
    expectedRunFence: frozen.mergeBlocks[1].runFence
  }), { code: 'MERGE_PREDECESSOR_CONFLICT' });

  assert.deepEqual(replayed, second);
  assert.deepEqual(mergeInvocations.map(({ blockId, members, predecessor: bound }) => ({
    blockId, members, predecessor: bound
  })), [{
    blockId: 'block-001', members: [1, 2, 3, 4, 5, 6], predecessor: null
  }, {
    blockId: 'block-002', members: [7], predecessor
  }]);
  assert.deepEqual(
    mergeInvocations.map(({ episodeCandidateResults }) => (
      episodeCandidateResults.map(({ episodeIndex }) => episodeIndex)
    )),
    [[1, 2, 3, 4, 5, 6], [1, 2, 3, 4, 5, 6, 7]]
  );
  assert.equal(mergeInvocations.every(({ episodeCandidateResults }) => (
    episodeCandidateResults.every(({ episode }) => (
      typeof episode.text === 'string' && episode.text.includes('走进场景。')
    ))
  )), true);
  assert.equal(second.status, 'committed');
  assert.deepEqual(second.predecessor, predecessor);
  const status = await fixture.supervisor.getStatus({ projectId: created.projectId });
  assert.deepEqual(status.mergeBlocks.map(({ blockId, status: blockStatus }) => ({
    blockId, status: blockStatus
  })), [{ blockId: 'block-001', status: 'committed' }, {
    blockId: 'block-002', status: 'committed'
  }]);
  assert.equal((await fixture.supervisor.getPartition({
    projectId: created.projectId,
    partitionRevision: first.partitionRevision
  })).blockId, 'block-001');
  assert.equal((await fixture.supervisor.getPartition({
    projectId: created.projectId,
    partitionRevision: second.partitionRevision
  })).blockId, 'block-002');
});

test('successor merges extend a persisted identity through the full predecessor chain', async (context) => {
  const screenplay = Array.from({ length: 13 }, (_, index) => [
    `第${index + 1}集 跨块身份`,
    `第${index + 1}场 场景${index + 1}`,
    `林舟在第${index + 1}集穿着同一件工作服。`
  ].join('\n')).join('\n');
  const evidenceFor = (episodeIndex) => {
    const text = `林舟在第${episodeIndex}集`;
    const startByte = Buffer.byteLength(screenplay.slice(0, screenplay.indexOf(text)));
    return {
      sceneIndex: episodeIndex,
      startByte,
      endByte: startByte + Buffer.byteLength(text),
      text
    };
  };
  const mergeInvocations = [];
  const fixture = await createFixture(context, {
    runCategoryTurn: async (invocation) => ({
      output: {
        episodeIndex: invocation.episodeIndex,
        category: invocation.category,
        sourceFingerprint: invocation.sourceFingerprint,
        candidates: invocation.category === 'characters'
          && [1, 7, 13].includes(invocation.episodeIndex)
          ? [{
              proposedName: '林舟',
              appearanceSetting: '工作服',
              evidence: [evidenceFor(invocation.episodeIndex)]
            }]
          : []
      },
      toolCalls: []
    }),
    runMergeTurn: async (invocation) => {
      mergeInvocations.push(structuredClone(invocation));
      const candidateIds = {
        'block-001': ['CAND-EP0001-CHAR-0001'],
        'block-002': ['CAND-EP0001-CHAR-0001', 'CAND-EP0007-CHAR-0001'],
        'block-003': [
          'CAND-EP0001-CHAR-0001', 'CAND-EP0007-CHAR-0001',
          'CAND-EP0013-CHAR-0001'
        ]
      }[invocation.blockId];
      return { operations: [{
        type: 'group',
        category: 'characters',
        candidateIds,
        referenceCandidateId: 'CAND-EP0001-CHAR-0001',
        reviewReasons: [],
        inputFingerprint: invocation.inputFingerprint,
        rulesFingerprint: invocation.rules.fingerprint
      }] };
    }
  });
  const created = await fixture.supervisor.createProject({
    displayName: '跨固定块延续身份',
    screenplay: { filename: 'shared-identity.txt', buffer: Buffer.from(screenplay) }
  });
  const frozen = await fixture.supervisor.start({ projectId: created.projectId });
  for (let episodeIndex = 1; episodeIndex <= 13; episodeIndex += 1) {
    await fixture.supervisor.extractEpisode({
      projectId: created.projectId,
      episodeIndex,
      operationId: `extract-shared-identity-${episodeIndex}`
    });
  }
  const first = await fixture.supervisor.merge({
    projectId: created.projectId,
    blockId: 'block-001',
    operationId: 'merge-shared-identity-001',
    expectedPredecessor: null,
    expectedRunFence: frozen.mergeBlocks[0].runFence
  });
  const predecessor = {
    revisionId: first.partitionRevision,
    partitionHash: first.partitionHash
  };
  const project = await fixture.workspace.getProject(created.projectId);
  const storage = currentScreenplayStoragePaths(projectOwnerPath(project.projectRoot, 'screenplay'));
  const predecessorReceiptPath = join(storage.coreferenceCandidates, '第0001集.json');
  const originalReceipt = await readFile(predecessorReceiptPath, 'utf8');
  const tamperedReceipt = JSON.parse(originalReceipt);
  tamperedReceipt.candidates[0].proposedName = '林舟被替换';
  await writeFile(predecessorReceiptPath, `${JSON.stringify(tamperedReceipt, null, 2)}\n`, 'utf8');
  const contentTamperingPeer = createScreenplayPipelineSupervisor({
    workspace: fixture.workspace,
    runMergeTurn: async (invocation) => {
      invocation.episodeCandidateResults[0].candidates[0].proposedName = '触发调用后完整性拒绝';
      return { operations: [] };
    }
  });
  await assert.rejects(contentTamperingPeer.merge({
    projectId: created.projectId,
    blockId: 'block-002',
    operationId: 'merge-shared-content-tampered',
    expectedPredecessor: predecessor,
    expectedRunFence: frozen.mergeBlocks[1].runFence
  }), { code: 'MERGE_PREDECESSOR_RECEIPT_CONFLICT' });
  await writeFile(predecessorReceiptPath, originalReceipt, 'utf8');
  const tamperingPeer = createScreenplayPipelineSupervisor({
    workspace: fixture.workspace,
    runMergeTurn: async (invocation) => {
      invocation.predecessorGroups[0].candidateIds.length = 0;
      return { operations: [] };
    }
  });
  await assert.rejects(tamperingPeer.merge({
    projectId: created.projectId,
    blockId: 'block-002',
    operationId: 'merge-shared-identity-tampered',
    expectedPredecessor: predecessor,
    expectedRunFence: frozen.mergeBlocks[1].runFence
  }), { code: 'MERGE_INVOCATION_TAMPERED' });
  const second = await fixture.supervisor.merge({
    projectId: created.projectId,
    blockId: 'block-002',
    operationId: 'merge-shared-identity-002',
    expectedPredecessor: predecessor,
    expectedRunFence: frozen.mergeBlocks[1].runFence
  });
  const partition = await fixture.supervisor.getPartition({
    projectId: created.projectId,
    partitionRevision: second.partitionRevision
  });

  assert.deepEqual(mergeInvocations[1].predecessorGroups, [{
    groupId: 'block-001-CHAR-0001',
    category: 'characters',
    candidateIds: ['CAND-EP0001-CHAR-0001'],
    referenceCandidateId: 'CAND-EP0001-CHAR-0001',
    reviewReasons: []
  }]);
  assert.deepEqual(partition.groups[0].candidateIds, [
    'CAND-EP0001-CHAR-0001', 'CAND-EP0007-CHAR-0001'
  ]);
  const thirdPredecessor = {
    revisionId: second.partitionRevision,
    partitionHash: second.partitionHash
  };
  const third = await fixture.supervisor.merge({
    projectId: created.projectId,
    blockId: 'block-003',
    operationId: 'merge-shared-identity-003',
    expectedPredecessor: thirdPredecessor,
    expectedRunFence: frozen.mergeBlocks[2].runFence
  });
  const thirdPartition = await fixture.supervisor.getPartition({
    projectId: created.projectId,
    partitionRevision: third.partitionRevision
  });
  assert.deepEqual(thirdPartition.groups[0].candidateIds, [
    'CAND-EP0001-CHAR-0001', 'CAND-EP0007-CHAR-0001', 'CAND-EP0013-CHAR-0001'
  ]);
});

test('independent services allow only one active merge Agent owner for a project', async (context) => {
  let releaseFirst;
  let markFirstEntered;
  let markSecondEntered;
  const firstEntered = new Promise((resolve) => { markFirstEntered = resolve; });
  const secondEntered = new Promise((resolve) => { markSecondEntered = resolve; });
  const firstCanFinish = new Promise((resolve) => { releaseFirst = resolve; });
  const setup = await createReadyMergeFixture(context, async (invocation) => {
    markFirstEntered();
    await firstCanFinish;
    return { operations: validMergeOperations(invocation) };
  });
  const independentWorkspace = createSoftwareWorkspace({
    softwareRoot: setup.fixture.softwareRoot,
    engineRoot: setup.fixture.engineRoot
  });
  const peer = createScreenplayPipelineSupervisor({
    workspace: independentWorkspace,
    runMergeTurn: async (invocation) => {
      markSecondEntered();
      return { operations: validMergeOperations(invocation) };
    }
  });
  const first = setup.merge();
  await firstEntered;
  const second = peer.mergeFirstBlock({
    projectId: setup.created.projectId,
    operationId: 'merge-competing-owner',
    expectedPredecessor: null,
    expectedRunFence: setup.frozen.mergeBlocks[0].runFence
  });

  const peerEnteredWhileOwned = await Promise.race([
    secondEntered.then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), 100))
  ]);
  releaseFirst();
  const outcomes = await Promise.allSettled([first, second]);
  assert.equal(peerEnteredWhileOwned, false);
  assert.equal(outcomes.filter(({ status }) => status === 'fulfilled').length, 1);
  assert.deepEqual(outcomes.filter(({ status }) => status === 'rejected')
    .map(({ reason }) => reason.code), ['MERGE_PREDECESSOR_CONFLICT']);
});

test('a separate process cannot enter the merge Agent while the project owner is held', async (context) => {
  const setup = await createReadyMergeFixture(context, async (invocation) => ({
    operations: validMergeOperations(invocation)
  }));
  const child = spawn(process.execPath, [
    join(process.cwd(), 'tests', 'fixtures', 'screenplay-merge-process.mjs'),
    setup.fixture.softwareRoot,
    setup.fixture.engineRoot,
    setup.created.projectId,
    'merge-child-process-owner',
    JSON.stringify(setup.frozen.mergeBlocks[0].runFence)
  ], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true });
  context.after(() => {
    if (child.exitCode === null) child.kill();
  });
  const stderr = [];
  child.stderr.on('data', (chunk) => stderr.push(Buffer.from(chunk)));
  const messages = [];
  const nextMessage = (type) => new Promise((resolve, reject) => {
    const onMessage = (message) => {
      messages.push(message);
      if (message?.type !== type) return;
      cleanup();
      resolve(message);
    };
    const onExit = (code, signal) => {
      cleanup();
      reject(new Error(Buffer.concat(stderr).toString('utf8')
        || `merge child exited before ${type}: ${signal ?? code}; ${JSON.stringify(messages)}`));
    };
    const cleanup = () => {
      child.off('message', onMessage);
      child.off('exit', onExit);
    };
    child.on('message', onMessage);
    child.once('exit', onExit);
  });
  await nextMessage('agent_entered');
  let peerAgentEntered = false;
  const peer = createScreenplayPipelineSupervisor({
    workspace: createSoftwareWorkspace({
      softwareRoot: setup.fixture.softwareRoot,
      engineRoot: setup.fixture.engineRoot
    }),
    runMergeTurn: async (invocation) => {
      peerAgentEntered = true;
      return { operations: validMergeOperations(invocation) };
    }
  });
  const peerMerge = peer.mergeFirstBlock({
    projectId: setup.created.projectId,
    operationId: 'merge-parent-process-owner',
    expectedPredecessor: null,
    expectedRunFence: setup.frozen.mergeBlocks[0].runFence
  }).then(
    () => ({ status: 'fulfilled' }),
    (error) => ({ status: 'rejected', code: error.code })
  );

  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(peerAgentEntered, false);
  child.send({ type: 'release' });
  const childResult = await nextMessage('fulfilled');
  const peerResult = await peerMerge;
  assert.equal(childResult.result.status, 'committed');
  assert.deepEqual(peerResult, { status: 'rejected', code: 'MERGE_PREDECESSOR_CONFLICT' });
  assert.equal(peerAgentEntered, false);
});

test('first merge invocation binds successful receipts and confirmed failed members', async (context) => {
  const screenplay = screenplayEpisodes(2);
  const candidateText = '角色1';
  const candidateStart = Buffer.byteLength(screenplay.slice(0, screenplay.indexOf(candidateText)));
  const invocations = [];
  const fixture = await createFixture(context, {
    runCategoryTurn: async (invocation) => {
      const output = {
        episodeIndex: invocation.episodeIndex,
        category: invocation.category,
        sourceFingerprint: invocation.sourceFingerprint,
        candidates: invocation.episodeIndex === 1 && invocation.category === 'characters'
          ? [{
              proposedName: '角色1',
              appearanceSetting: '第一集造型',
              evidence: [{
                sceneIndex: 1,
                startByte: candidateStart,
                endByte: candidateStart + Buffer.byteLength(candidateText),
                text: candidateText
              }]
            }]
          : []
      };
      if (invocation.episodeIndex === 2 && invocation.category === 'props') {
        output.candidatez = output.candidates;
        delete output.candidates;
      }
      return { output, toolCalls: [] };
    },
    runMergeTurn: async (invocation) => {
      invocations.push(invocation);
      return {
        operations: [{
          type: 'group',
          category: 'characters',
          candidateIds: ['CAND-EP0001-CHAR-0001'],
          referenceCandidateId: 'CAND-EP0001-CHAR-0001',
          reviewReasons: [],
          inputFingerprint: invocation.inputFingerprint,
          rulesFingerprint: invocation.rules.fingerprint
        }]
      };
    }
  });
  const created = await fixture.supervisor.createProject({
    displayName: '成功与确认失败成员',
    screenplay: { filename: 'two-episodes.txt', buffer: Buffer.from(screenplay) }
  });
  const frozen = await fixture.supervisor.start({ projectId: created.projectId });
  await fixture.supervisor.extractEpisode({
    projectId: created.projectId, episodeIndex: 1, operationId: 'extract-successful-member'
  });
  await fixture.supervisor.extractEpisode({
    projectId: created.projectId, episodeIndex: 2, operationId: 'extract-failed-member'
  });
  await fixture.supervisor.resolveEpisodeFailure({
    projectId: created.projectId,
    episodeIndex: 2,
    operationId: 'confirm-failed-member',
    disposition: 'continue_with_successful_episodes'
  });

  const merged = await fixture.supervisor.mergeFirstBlock({
    projectId: created.projectId,
    operationId: 'merge-success-and-failed',
    expectedPredecessor: null,
    expectedRunFence: frozen.mergeBlocks[0].runFence
  });

  assert.equal(invocations.length, 1);
  assert.deepEqual(invocations[0], {
    blockId: 'block-001',
    members: [1, 2],
    candidateReceiptHashes: [{
      episodeIndex: 1,
      receiptHash: invocations[0]?.candidateReceiptHashes[0].receiptHash
    }],
    failedMembers: [2],
    predecessor: null,
    runFence: frozen.mergeBlocks[0].runFence,
    rules: frozen.mergeBlocks[0].rules,
    sourceFingerprint: frozen.sourceFingerprint,
    inputFingerprint: invocations[0]?.inputFingerprint,
    episodeCandidateResults: invocations[0]?.episodeCandidateResults,
    predecessorGroups: [],
    outputSchema: invocations[0]?.outputSchema,
    prompt: 'merge test prompt\n'
  });
  assert.deepEqual(invocations[0].outputSchema.properties.operations.items.properties.reviewReasons, {
    type: 'array',
    uniqueItems: true,
    items: {
      type: 'string',
      enum: ['identity', 'visual_form', 'category', 'name', 'production_qualification']
    }
  });
  assert.equal('candidates' in invocations[0], false);
  assert.equal(invocations[0].episodeCandidateResults.length, 1);
  assert.equal(invocations[0].episodeCandidateResults[0].episodeIndex, 1);
  assert.equal(invocations[0].episodeCandidateResults[0].episode.text, [
    '第1集 剧集1',
    '第1场 场景1',
    '角色1走进场景。',
    ''
  ].join('\n'));
  assert.deepEqual(invocations[0].episodeCandidateResults.flatMap(({ candidates }) => candidates)
    .map((candidate) => ({
    candidateId: candidate.candidateId,
    category: candidate.category,
    proposedName: candidate.proposedName,
    appearanceSetting: candidate.appearanceSetting
    })), [{
    candidateId: 'CAND-EP0001-CHAR-0001',
    category: 'characters',
    proposedName: '角色1',
    appearanceSetting: '第一集造型'
  }]);
  assert.match(invocations[0].candidateReceiptHashes[0].receiptHash, /^[a-f0-9]{64}$/u);
  assert.match(invocations[0].inputFingerprint, /^[a-f0-9]{64}$/u);
  assert.equal(merged.status, 'committed');
  assert.match(merged.partitionRevision, /^[0-9a-f-]{36}$/u);
  assert.match(merged.partitionHash, /^[a-f0-9]{64}$/u);

  const status = await fixture.supervisor.getStatus({ projectId: created.projectId });
  assert.deepEqual(status.mergeBlocks[0], merged);
  const partition = await fixture.supervisor.getPartition({
    projectId: created.projectId,
    partitionRevision: merged.partitionRevision
  });
  assert.deepEqual(partition.groups, [{
    groupId: 'block-001-CHAR-0001',
    category: 'characters',
    candidateIds: ['CAND-EP0001-CHAR-0001'],
    referenceCandidateId: 'CAND-EP0001-CHAR-0001',
    reviewReasons: []
  }]);
  assert.equal(Object.hasOwn(partition, 'operations'), false);
  const project = await fixture.workspace.getProject(created.projectId);
  const storage = currentScreenplayStoragePaths(projectOwnerPath(project.projectRoot, 'screenplay'));
  assert.equal(storage.firstMergePartitionStaging, join(
    projectOwnerPath(project.projectRoot, 'screenplay'),
    '.runtime', 'staging', 'first-merge-partition'
  ));
  assert.deepEqual((await readdir(storage.coreferencePartitions)).sort(), ['CURRENT', 'revisions']);
});

test('merge rereads the editable prompt for every retry without persisting prompt bindings', async (context) => {
  const screenplay = screenplayEpisodes(1);
  const candidateText = '角色1';
  const candidateStart = Buffer.byteLength(screenplay.slice(0, screenplay.indexOf(candidateText)));
  const prompts = [];
  let fixture;
  fixture = await createFixture(context, {
    runCategoryTurn: async (invocation) => ({
      output: {
        episodeIndex: invocation.episodeIndex,
        category: invocation.category,
        sourceFingerprint: invocation.sourceFingerprint,
        candidates: invocation.category === 'characters' ? [{
          proposedName: '角色1',
          appearanceSetting: '',
          evidence: [{
            sceneIndex: 1,
            startByte: candidateStart,
            endByte: candidateStart + Buffer.byteLength(candidateText),
            text: candidateText
          }]
        }] : []
      },
      toolCalls: []
    }),
    runMergeTurn: async (invocation) => {
      prompts.push(invocation.prompt);
      if (prompts.length === 1) {
        await writeFile(
          join(fixture.workspace.sharedAssetsRoot, '剧本资产分析', '归并.md'),
          'merge prompt changed before retry\n',
          'utf8'
        );
        throw new Error('controlled first merge attempt failure');
      }
      return {
        operations: [{
          type: 'group',
          category: 'characters',
          candidateIds: ['CAND-EP0001-CHAR-0001'],
          referenceCandidateId: 'CAND-EP0001-CHAR-0001',
          reviewReasons: [],
          inputFingerprint: invocation.inputFingerprint,
          rulesFingerprint: invocation.rules.fingerprint
        }]
      };
    }
  });
  const created = await fixture.supervisor.createProject({
    displayName: '实时归并提示',
    screenplay: { filename: 'one-episode.txt', buffer: Buffer.from(screenplay) }
  });
  const frozen = await fixture.supervisor.start({ projectId: created.projectId });
  await writeFile(
    join(fixture.workspace.sharedAssetsRoot, '剧本资产分析', '归并.md'),
    'merge prompt before retry\n',
    'utf8'
  );
  await fixture.supervisor.extractEpisode({
    projectId: created.projectId, episodeIndex: 1, operationId: 'extract-for-live-merge-prompt'
  });

  const merged = await fixture.supervisor.mergeFirstBlock({
    projectId: created.projectId,
    operationId: 'merge-with-live-prompt',
    expectedPredecessor: null,
    expectedRunFence: frozen.mergeBlocks[0].runFence
  });

  assert.equal(merged.status, 'committed');
  assert.deepEqual(prompts, [
    'merge prompt before retry\n',
    'merge prompt changed before retry\n'
  ]);
  const partition = await fixture.supervisor.getPartition({
    projectId: created.projectId,
    partitionRevision: merged.partitionRevision
  });
  assert.equal(Object.hasOwn(partition, 'prompt'), false);
  assert.equal(Object.hasOwn(partition, 'promptHash'), false);
  assert.equal(Object.hasOwn(partition, 'promptRevision'), false);
  assert.doesNotMatch(
    JSON.stringify(partition),
    /merge prompt before retry|merge prompt changed before retry/u
  );
});

const createReadyMergeFixture = async (context, responseForInvocation, options = {}) => {
  const screenplay = [
    '第一集 归并验证',
    '第1场 工作间',
    '林舟拿起铜钥匙。'
  ].join('\n');
  const evidenceFor = (text) => {
    const startByte = Buffer.byteLength(screenplay.slice(0, screenplay.indexOf(text)));
    return { sceneIndex: 1, startByte, endByte: startByte + Buffer.byteLength(text), text };
  };
  const fixture = await createFixture(context, {
    runCategoryTurn: async (invocation) => ({
      output: {
        episodeIndex: invocation.episodeIndex,
        category: invocation.category,
        sourceFingerprint: invocation.sourceFingerprint,
        candidates: invocation.category === 'characters'
          ? [{ proposedName: '林舟', appearanceSetting: '工作服', evidence: [evidenceFor('林舟')] }]
          : invocation.category === 'props'
            ? [{ proposedName: '铜钥匙', appearanceSetting: '旧铜钥匙', evidence: [evidenceFor('铜钥匙')] }]
            : []
      },
      toolCalls: []
    }),
    runMergeTurn: responseForInvocation,
    ...(options.mergeMaybeFault ? { mergeMaybeFault: options.mergeMaybeFault } : {}),
    ...(options.partitionMaybeFault ? { partitionMaybeFault: options.partitionMaybeFault } : {})
  });
  const created = await fixture.supervisor.createProject({
    displayName: '归并拒绝验证',
    screenplay: { filename: 'merge-validation.txt', buffer: Buffer.from(screenplay) }
  });
  const frozen = await fixture.supervisor.start({ projectId: created.projectId });
  await fixture.supervisor.extractEpisode({
    projectId: created.projectId, episodeIndex: 1, operationId: 'extract-merge-validation'
  });
  return {
    fixture,
    created,
    frozen,
    merge: () => fixture.supervisor.mergeFirstBlock({
      projectId: created.projectId,
      operationId: 'merge-validation-operation',
      expectedPredecessor: null,
      expectedRunFence: frozen.mergeBlocks[0].runFence
    })
  };
};

const validMergeOperations = (invocation) => [{
  type: 'group',
  category: 'characters',
  candidateIds: ['CAND-EP0001-CHAR-0001'],
  referenceCandidateId: 'CAND-EP0001-CHAR-0001',
  reviewReasons: [],
  inputFingerprint: invocation.inputFingerprint,
  rulesFingerprint: invocation.rules.fingerprint
}, {
  type: 'group',
  category: 'props',
  candidateIds: ['CAND-EP0001-PROP-0001'],
  referenceCandidateId: 'CAND-EP0001-PROP-0001',
  reviewReasons: [],
  inputFingerprint: invocation.inputFingerprint,
  rulesFingerprint: invocation.rules.fingerprint
}];

for (const rejected of [{
  label: 'missing candidate',
  code: 'MERGE_CANDIDATE_MISSING',
  response: (invocation) => ({ operations: validMergeOperations(invocation).slice(0, 1) })
}, {
  label: 'duplicate consumption',
  code: 'MERGE_CANDIDATE_DUPLICATED',
  response: (invocation) => ({ operations: [
    validMergeOperations(invocation)[0],
    validMergeOperations(invocation)[0],
    validMergeOperations(invocation)[1]
  ] })
}, {
  label: 'unknown consumed candidate',
  code: 'MERGE_UNKNOWN_CANDIDATE_REFERENCE',
  response: (invocation) => ({ operations: [{
    ...validMergeOperations(invocation)[0],
    candidateIds: ['CAND-UNKNOWN-0001'],
    referenceCandidateId: 'CAND-UNKNOWN-0001'
  }] })
}, {
  label: 'cross-category consumption',
  code: 'MERGE_CATEGORY_CROSSOVER',
  response: (invocation) => ({ operations: [{
    ...validMergeOperations(invocation)[0],
    candidateIds: ['CAND-EP0001-PROP-0001'],
    referenceCandidateId: 'CAND-EP0001-PROP-0001'
  }] })
}, {
  label: 'unknown representative reference',
  code: 'MERGE_UNKNOWN_CANDIDATE_REFERENCE',
  response: (invocation) => ({ operations: [{
    ...validMergeOperations(invocation)[0],
    referenceCandidateId: 'CAND-UNKNOWN-0002'
  }] })
}, {
  label: 'cross-category representative reference',
  code: 'MERGE_CATEGORY_CROSSOVER',
  response: (invocation) => ({ operations: [{
    ...validMergeOperations(invocation)[0],
    referenceCandidateId: 'CAND-EP0001-PROP-0001'
  }] })
}, {
  label: 'tampered input fingerprint',
  code: 'MERGE_OPERATIONS_INVALID',
  response: (invocation) => ({ operations: [{
    ...validMergeOperations(invocation)[0],
    inputFingerprint: 'f'.repeat(64)
  }] })
}, {
  label: 'tampered rules fingerprint',
  code: 'MERGE_OPERATIONS_INVALID',
  response: (invocation) => ({ operations: [{
    ...validMergeOperations(invocation)[0],
    rulesFingerprint: 'e'.repeat(64)
  }] })
}, {
  label: 'agent-selected partition identity',
  code: 'MERGE_OPERATIONS_INVALID',
  response: (invocation) => ({
    operations: validMergeOperations(invocation),
    partitionRevision: 'agent-decided-revision'
  })
}]) {
  test(`first merge rejects ${rejected.label} without publishing a partition`, async (context) => {
    const setup = await createReadyMergeFixture(context, rejected.response);

    await assert.rejects(setup.merge(), (error) => error?.code === 'MERGE_BLOCK_BLOCKED'
      && error.cause?.code === rejected.code);

    const status = await setup.fixture.supervisor.getStatus({ projectId: setup.created.projectId });
    assert.equal(status.mergeBlocks[0].status, 'blocked');
    assert.equal(status.mergeBlocks[0].mergeAttempts, 3);
    assert.equal(status.mergeBlocks[0].lastErrorCode, rejected.code);
    assert.equal(status.mergeBlocks[0].partitionRevision, null);
    assert.equal(status.mergeBlocks[0].partitionHash, null);
  });
}

test('first merge fails closed when the Agent mutates its invocation binding', async (context) => {
  const setup = await createReadyMergeFixture(context, async (invocation) => {
    invocation.candidateReceiptHashes.length = 0;
    invocation.rules.fingerprint = 'f'.repeat(64);
    return { operations: validMergeOperations(invocation) };
  });

  await assert.rejects(setup.merge(), { code: 'MERGE_INVOCATION_TAMPERED' });

  const status = await setup.fixture.supervisor.getStatus({ projectId: setup.created.projectId });
  assert.equal(status.mergeBlocks[0].partitionRevision, null);
  assert.equal(status.mergeBlocks[0].partitionHash, null);
});

test('a succeeded member without its verified candidate receipt is not reported ready', async (context) => {
  const setup = await createReadyMergeFixture(context, async (invocation) => ({
    operations: validMergeOperations(invocation)
  }));
  const project = await setup.fixture.workspace.getProject(setup.created.projectId);
  const storage = currentScreenplayStoragePaths(projectOwnerPath(project.projectRoot, 'screenplay'));
  await rm(join(storage.coreferenceCandidates, '第0001集.json'));

  const status = await setup.fixture.supervisor.getStatus({ projectId: setup.created.projectId });
  assert.equal(status.mergeBlocks[0].status, 'candidate_receipt_invalid');
  assert.deepEqual(status.mergeBlocks[0].candidateReceiptHashes, []);
  await assert.rejects(setup.merge(), { code: 'MERGE_CANDIDATE_RECEIPT_INVALID' });
});

test('unresolved and cancelled episodes never enter the first merge invocation', async (context) => {
  let mergeCalls = 0;
  const fixture = await createFixture(context, {
    runCategoryTurn: async (invocation) => {
      const output = {
        episodeIndex: invocation.episodeIndex,
        category: invocation.category,
        sourceFingerprint: invocation.sourceFingerprint,
        candidates: []
      };
      if (invocation.category === 'props') {
        output.candidatez = [];
        delete output.candidates;
      }
      return { output, toolCalls: [] };
    },
    runMergeTurn: async () => {
      mergeCalls += 1;
      return { operations: [] };
    }
  });
  const created = await fixture.supervisor.createProject({
    displayName: '不可归并剧集',
    screenplay: { filename: 'failed.txt', buffer: Buffer.from(screenplayEpisodes(1)) }
  });
  const frozen = await fixture.supervisor.start({ projectId: created.projectId });
  await fixture.supervisor.extractEpisode({
    projectId: created.projectId, episodeIndex: 1, operationId: 'extract-unmergeable'
  });
  const mergeInput = {
    projectId: created.projectId,
    operationId: 'merge-unmergeable',
    expectedPredecessor: null,
    expectedRunFence: frozen.mergeBlocks[0].runFence
  };

  await assert.rejects(fixture.supervisor.mergeFirstBlock(mergeInput), {
    code: 'MERGE_BLOCK_NOT_READY'
  });
  await fixture.supervisor.resolveEpisodeFailure({
    projectId: created.projectId,
    episodeIndex: 1,
    operationId: 'cancel-unmergeable',
    disposition: 'cancel'
  });
  await assert.rejects(fixture.supervisor.mergeFirstBlock(mergeInput), {
    code: 'MERGE_BLOCK_NOT_MERGEABLE'
  });
  assert.equal(mergeCalls, 0);
  assert.equal((await fixture.supervisor.getStatus({
    projectId: created.projectId
  })).mergeBlocks[0].status, 'not_mergeable');
});

test('an all-failed block is gated before confirmation and commits a no-op without Agent after confirmation', async (context) => {
  let mergeCalls = 0;
  const fixture = await createFixture(context, {
    runCategoryTurn: async (invocation) => {
      const output = {
        episodeIndex: invocation.episodeIndex,
        category: invocation.category,
        sourceFingerprint: invocation.sourceFingerprint,
        candidates: []
      };
      if (invocation.category === 'props') {
        output.candidatez = [];
        delete output.candidates;
      }
      return { output, toolCalls: [] };
    },
    runMergeTurn: async () => {
      mergeCalls += 1;
      return { operations: [] };
    }
  });
  const created = await fixture.supervisor.createProject({
    displayName: '全失败首块边界',
    screenplay: { filename: 'all-failed.txt', buffer: Buffer.from(screenplayEpisodes(1)) }
  });
  const frozen = await fixture.supervisor.start({ projectId: created.projectId });
  await fixture.supervisor.extractEpisode({
    projectId: created.projectId, episodeIndex: 1, operationId: 'extract-all-failed'
  });
  const mergeInput = {
    projectId: created.projectId,
    operationId: 'merge-all-failed',
    expectedPredecessor: null,
    expectedRunFence: frozen.mergeBlocks[0].runFence
  };
  await assert.rejects(fixture.supervisor.mergeFirstBlock(mergeInput), {
    code: 'MERGE_BLOCK_NOT_READY'
  });
  await fixture.supervisor.resolveEpisodeFailure({
    projectId: created.projectId,
    episodeIndex: 1,
    operationId: 'confirm-all-failed',
    disposition: 'continue_with_successful_episodes'
  });

  const committed = await fixture.supervisor.mergeFirstBlock(mergeInput);

  assert.equal(mergeCalls, 0);
  assert.equal(committed.status, 'committed');
  assert.equal(committed.noOp, true);
  const block = (await fixture.supervisor.getStatus({
    projectId: created.projectId
  })).mergeBlocks[0];
  assert.deepEqual(block, committed);
  const partition = await fixture.supervisor.getPartition({
    projectId: created.projectId,
    partitionRevision: committed.partitionRevision
  });
  assert.equal(partition.checkpointType, 'noop');
  assert.deepEqual(partition.members, [1]);
  assert.deepEqual(partition.failedMembers, [1]);
  assert.equal(partition.predecessor, null);
  assert.deepEqual(partition.groups, []);
});

test('a successor no-op checkpoint binds its fixed failed member and predecessor hash without Agent', async (context) => {
  let mergeCalls = 0;
  const screenplay = screenplayEpisodes(7);
  const candidateText = '角色1';
  const candidateStart = Buffer.byteLength(screenplay.slice(0, screenplay.indexOf(candidateText)));
  const fixture = await createFixture(context, {
    runCategoryTurn: async (invocation) => {
      const output = {
        episodeIndex: invocation.episodeIndex,
        category: invocation.category,
        sourceFingerprint: invocation.sourceFingerprint,
        candidates: invocation.episodeIndex === 1 && invocation.category === 'characters'
          ? [{
              proposedName: '角色1',
              appearanceSetting: '第一集造型',
              evidence: [{
                sceneIndex: 1,
                startByte: candidateStart,
                endByte: candidateStart + Buffer.byteLength(candidateText),
                text: candidateText
              }]
            }]
          : []
      };
      if (invocation.episodeIndex === 7 && invocation.category === 'props') {
        output.candidatez = [];
        delete output.candidates;
      }
      return { output, toolCalls: [] };
    },
    runMergeTurn: async (invocation) => {
      mergeCalls += 1;
      return { operations: [{
        type: 'group',
        category: 'characters',
        candidateIds: ['CAND-EP0001-CHAR-0001'],
        referenceCandidateId: 'CAND-EP0001-CHAR-0001',
        reviewReasons: [],
        inputFingerprint: invocation.inputFingerprint,
        rulesFingerprint: invocation.rules.fingerprint
      }] };
    }
  });
  const created = await fixture.supervisor.createProject({
    displayName: '后继全失败空操作检查点',
    screenplay: { filename: 'seven-episodes.txt', buffer: Buffer.from(screenplay) }
  });
  const frozen = await fixture.supervisor.start({ projectId: created.projectId });
  for (let episodeIndex = 1; episodeIndex <= 7; episodeIndex += 1) {
    await fixture.supervisor.extractEpisode({
      projectId: created.projectId,
      episodeIndex,
      operationId: `extract-successor-noop-${episodeIndex}`
    });
  }
  await fixture.supervisor.resolveEpisodeFailure({
    projectId: created.projectId,
    episodeIndex: 7,
    operationId: 'confirm-successor-noop-failure',
    disposition: 'continue_with_successful_episodes'
  });
  const first = await fixture.supervisor.merge({
    projectId: created.projectId,
    blockId: 'block-001',
    operationId: 'merge-before-successor-noop',
    expectedPredecessor: null,
    expectedRunFence: frozen.mergeBlocks[0].runFence
  });
  const predecessor = {
    revisionId: first.partitionRevision,
    partitionHash: first.partitionHash
  };
  const second = await fixture.supervisor.merge({
    projectId: created.projectId,
    blockId: 'block-002',
    operationId: 'merge-successor-noop',
    expectedPredecessor: predecessor,
    expectedRunFence: frozen.mergeBlocks[1].runFence
  });

  assert.equal(mergeCalls, 1);
  assert.equal(second.noOp, true);
  const partition = await fixture.supervisor.getPartition({
    projectId: created.projectId,
    partitionRevision: second.partitionRevision
  });
  assert.equal(partition.checkpointType, 'noop');
  assert.deepEqual(partition.members, [7]);
  assert.deepEqual(partition.failedMembers, [7]);
  assert.deepEqual(partition.predecessor, predecessor);
  assert.deepEqual(partition.groups, [{
    groupId: 'block-001-CHAR-0001',
    category: 'characters',
    candidateIds: ['CAND-EP0001-CHAR-0001'],
    referenceCandidateId: 'CAND-EP0001-CHAR-0001',
    reviewReasons: []
  }]);
});

test('merge retries are bounded, persist blocked, and successor extraction cannot merge across the gap', async (context) => {
  let mergeCalls = 0;
  const attemptControls = [];
  const fixture = await createFixture(context, {
    runCategoryTurn: async (invocation) => ({
      output: {
        episodeIndex: invocation.episodeIndex,
        category: invocation.category,
        sourceFingerprint: invocation.sourceFingerprint,
        candidates: []
      },
      toolCalls: []
    }),
    runMergeTurn: async (_invocation, control) => {
      mergeCalls += 1;
      attemptControls.push({
        attempt: control.attempt,
        threadMode: control.threadMode,
        projectId: control.projectId,
        recordsIdentity: typeof control.recordInvocationIdentity === 'function'
      });
      return { operations: [], unexpected: true };
    }
  });
  const created = await fixture.supervisor.createProject({
    displayName: '归并阻塞缺口',
    screenplay: { filename: 'seven-episodes.txt', buffer: Buffer.from(screenplayEpisodes(7)) }
  });
  const frozen = await fixture.supervisor.start({ projectId: created.projectId });
  for (let episodeIndex = 1; episodeIndex <= 6; episodeIndex += 1) {
    await fixture.supervisor.extractEpisode({
      projectId: created.projectId,
      episodeIndex,
      operationId: `extract-blocked-${episodeIndex}`
    });
  }

  await assert.rejects(fixture.supervisor.merge({
    projectId: created.projectId,
    blockId: 'block-001',
    operationId: 'merge-blocked-001',
    expectedPredecessor: null,
    expectedRunFence: frozen.mergeBlocks[0].runFence
  }), { code: 'MERGE_BLOCK_BLOCKED' });
  assert.equal(mergeCalls, 3);
  assert.deepEqual(attemptControls, [{
    attempt: 1, threadMode: 'initial', projectId: created.projectId, recordsIdentity: true
  }, {
    attempt: 2, threadMode: 'new_thread', projectId: created.projectId, recordsIdentity: true
  }, {
    attempt: 3, threadMode: 'new_thread', projectId: created.projectId, recordsIdentity: true
  }]);

  const extracted = await fixture.supervisor.extractEpisode({
    projectId: created.projectId,
    episodeIndex: 7,
    operationId: 'extract-after-blocked-gap'
  });
  assert.equal(extracted.status, 'succeeded');
  const status = await fixture.supervisor.getStatus({ projectId: created.projectId });
  assert.equal(status.mergeBlocks[0].status, 'blocked');
  assert.equal(status.mergeBlocks[0].mergeAttempts, 3);
  assert.equal(status.mergeBlocks[0].lastErrorCode, 'MERGE_OPERATIONS_INVALID');
  assert.equal(status.mergeBlocks[1].status, 'waiting_predecessor');
  await assert.rejects(fixture.supervisor.merge({
    projectId: created.projectId,
    blockId: 'block-002',
    operationId: 'merge-must-not-cross-gap',
    expectedPredecessor: null,
    expectedRunFence: frozen.mergeBlocks[1].runFence
  }), { code: 'MERGE_PREDECESSOR_NOT_COMMITTED' });
  assert.equal(mergeCalls, 3);
});

test('same merge operation replays its immutable partition without another Agent call', async (context) => {
  let mergeCalls = 0;
  const setup = await createReadyMergeFixture(context, async (invocation) => {
    mergeCalls += 1;
    return { operations: validMergeOperations(invocation) };
  });

  const first = await setup.merge();
  const restarted = createScreenplayPipelineSupervisor({ workspace: setup.fixture.workspace });
  const replayed = await restarted.mergeFirstBlock({
    projectId: setup.created.projectId,
    operationId: 'merge-validation-operation',
    expectedPredecessor: null,
    expectedRunFence: setup.frozen.mergeBlocks[0].runFence
  });

  assert.deepEqual(replayed, first);
  assert.equal(mergeCalls, 1);
  assert.deepEqual((await restarted.start({
    projectId: setup.created.projectId
  })).mergeBlocks[0], first);
  assert.deepEqual(await restarted.getPartition({
    projectId: setup.created.projectId,
    partitionRevision: replayed.partitionRevision
  }), await setup.fixture.supervisor.getPartition({
    projectId: setup.created.projectId,
    partitionRevision: first.partitionRevision
  }));
});

test('Issue 10 partition revisions without checkpointType remain readable and replayable', async (context) => {
  let mergeCalls = 0;
  const setup = await createReadyMergeFixture(context, async (invocation) => {
    mergeCalls += 1;
    return { operations: validMergeOperations(invocation) };
  });
  const committed = await setup.merge();
  const project = await setup.fixture.workspace.getProject(setup.created.projectId);
  const storage = currentScreenplayStoragePaths(projectOwnerPath(project.projectRoot, 'screenplay'));
  const revisionPath = join(
    storage.coreferencePartitions,
    'revisions',
    `${committed.partitionRevision}.json`
  );
  const revision = JSON.parse(await readFile(revisionPath, 'utf8'));
  delete revision.checkpointType;
  const legacyPayload = {
    protocolVersion: revision.protocolVersion,
    revisionId: revision.revisionId,
    operationId: revision.operationId,
    operationHash: revision.operationHash,
    inputFingerprint: revision.inputFingerprint,
    blockId: revision.blockId,
    members: revision.members,
    candidateReceiptHashes: revision.candidateReceiptHashes,
    failedMembers: revision.failedMembers,
    predecessor: revision.predecessor,
    runFence: revision.runFence,
    rules: revision.rules,
    sourceFingerprint: revision.sourceFingerprint,
    groups: revision.groups
  };
  revision.partitionHash = createHash('sha256')
    .update(JSON.stringify(legacyPayload), 'utf8')
    .digest('hex');
  await writeFile(revisionPath, `${JSON.stringify(revision, null, 2)}\n`, 'utf8');
  await writeFile(join(storage.coreferencePartitions, 'CURRENT'), `${JSON.stringify({
    revisionId: revision.revisionId,
    partitionHash: revision.partitionHash
  }, null, 2)}\n`, 'utf8');

  const restarted = createScreenplayPipelineSupervisor({ workspace: setup.fixture.workspace });
  assert.equal((await restarted.getStatus({
    projectId: setup.created.projectId
  })).mergeBlocks[0].status, 'committed');
  assert.equal((await restarted.getPartition({
    projectId: setup.created.projectId,
    partitionRevision: revision.revisionId
  })).partitionHash, revision.partitionHash);
  const replayed = await restarted.mergeFirstBlock({
    projectId: setup.created.projectId,
    operationId: 'merge-validation-operation',
    expectedPredecessor: null,
    expectedRunFence: setup.frozen.mergeBlocks[0].runFence
  });
  assert.equal(replayed.partitionHash, revision.partitionHash);
  assert.equal(mergeCalls, 1);
});

for (const crashPhase of [
  'after_staging_persisted',
  'after_journal_prepared',
  'after_revision_installed',
  'before_current_switched',
  'after_current_switched'
]) {
  test(`restart replays one partition after ${crashPhase} crash`, async (context) => {
    let mergeCalls = 0;
    const setup = await createReadyMergeFixture(context, async (invocation) => {
      mergeCalls += 1;
      return { operations: validMergeOperations(invocation) };
    }, {
      partitionMaybeFault: (phase) => {
        if (phase === crashPhase) throw new Error(`injected partition crash at ${phase}`);
      }
    });

    await assert.rejects(setup.merge(), new RegExp(`injected partition crash at ${crashPhase}`, 'u'));
    const restarted = createScreenplayPipelineSupervisor({ workspace: setup.fixture.workspace });
    const recovered = await restarted.mergeFirstBlock({
      projectId: setup.created.projectId,
      operationId: 'merge-validation-operation',
      expectedPredecessor: null,
      expectedRunFence: setup.frozen.mergeBlocks[0].runFence
    });
    const replayed = await restarted.mergeFirstBlock({
      projectId: setup.created.projectId,
      operationId: 'merge-validation-operation',
      expectedPredecessor: null,
      expectedRunFence: setup.frozen.mergeBlocks[0].runFence
    });

    assert.deepEqual(replayed, recovered);
    assert.equal(mergeCalls, 1);
    assert.equal((await restarted.getStatus({
      projectId: setup.created.projectId
    })).mergeBlocks[0].status, 'committed');
  });
}

for (const crashPhase of [
  'after_staging_persisted',
  'after_journal_prepared',
  'after_revision_installed',
  'before_current_switched',
  'after_current_switched'
]) {
  test(`successor partition replays exactly once after ${crashPhase} crash`, async (context) => {
    let faultArmed = false;
    let mergeCalls = 0;
    const fixture = await createFixture(context, {
      runCategoryTurn: async (invocation) => ({
        output: {
          episodeIndex: invocation.episodeIndex,
          category: invocation.category,
          sourceFingerprint: invocation.sourceFingerprint,
          candidates: []
        },
        toolCalls: []
      }),
      runMergeTurn: async () => {
        mergeCalls += 1;
        return { operations: [] };
      },
      partitionMaybeFault: (phase) => {
        if (faultArmed && phase === crashPhase) {
          throw new Error(`injected successor partition crash at ${crashPhase}`);
        }
      }
    });
    const created = await fixture.supervisor.createProject({
      displayName: `后继分区崩溃 ${crashPhase}`,
      screenplay: { filename: 'seven-episodes.txt', buffer: Buffer.from(screenplayEpisodes(7)) }
    });
    const frozen = await fixture.supervisor.start({ projectId: created.projectId });
    for (let episodeIndex = 1; episodeIndex <= 7; episodeIndex += 1) {
      await fixture.supervisor.extractEpisode({
        projectId: created.projectId,
        episodeIndex,
        operationId: `extract-successor-crash-${episodeIndex}`
      });
    }
    const first = await fixture.supervisor.merge({
      projectId: created.projectId,
      blockId: 'block-001',
      operationId: 'merge-successor-crash-001',
      expectedPredecessor: null,
      expectedRunFence: frozen.mergeBlocks[0].runFence
    });
    const predecessor = {
      revisionId: first.partitionRevision,
      partitionHash: first.partitionHash
    };
    faultArmed = true;
    await assert.rejects(fixture.supervisor.merge({
      projectId: created.projectId,
      blockId: 'block-002',
      operationId: 'merge-successor-crash-002',
      expectedPredecessor: predecessor,
      expectedRunFence: frozen.mergeBlocks[1].runFence
    }), new RegExp(`injected successor partition crash at ${crashPhase}`, 'u'));

    const restarted = createScreenplayPipelineSupervisor({ workspace: fixture.workspace });
    const recovered = await restarted.merge({
      projectId: created.projectId,
      blockId: 'block-002',
      operationId: 'merge-successor-crash-002',
      expectedPredecessor: predecessor,
      expectedRunFence: frozen.mergeBlocks[1].runFence
    });

    assert.equal(recovered.status, 'committed');
    assert.deepEqual(recovered.predecessor, predecessor);
    assert.equal(mergeCalls, 2);
    assert.deepEqual((await restarted.getStatus({
      projectId: created.projectId
    })).mergeBlocks.map(({ status }) => status), ['committed', 'committed']);
  });
}

test('different operation, predecessor, and run fence conflict with a committed first partition', async (context) => {
  const setup = await createReadyMergeFixture(context, async (invocation) => ({
    operations: validMergeOperations(invocation)
  }));
  const committed = await setup.merge();
  const common = {
    projectId: setup.created.projectId,
    expectedPredecessor: null,
    expectedRunFence: setup.frozen.mergeBlocks[0].runFence
  };

  await assert.rejects(setup.fixture.supervisor.mergeFirstBlock({
    ...common,
    operationId: 'different-merge-operation'
  }), { code: 'MERGE_PREDECESSOR_CONFLICT' });
  await assert.rejects(setup.fixture.supervisor.mergeFirstBlock({
    ...common,
    operationId: 'merge-validation-operation',
    expectedPredecessor: {
      revisionId: committed.partitionRevision,
      partitionHash: committed.partitionHash
    }
  }), { code: 'MERGE_PREDECESSOR_CONFLICT' });
  await assert.rejects(setup.fixture.supervisor.mergeFirstBlock({
    ...common,
    operationId: 'merge-validation-operation',
    expectedRunFence: { ...common.expectedRunFence, fenceEpoch: 2 }
  }), { code: 'MERGE_RUN_FENCE_CONFLICT' });
  assert.deepEqual(await setup.fixture.supervisor.getStatus({
    projectId: setup.created.projectId
  }).then(({ mergeBlocks }) => mergeBlocks[0]), committed);
});

test('two independent Supervisors can CAS-commit only one first partition', async (context) => {
  const setup = await createReadyMergeFixture(context, async (invocation) => ({
    operations: validMergeOperations(invocation)
  }));
  const independentWorkspace = createSoftwareWorkspace({
    softwareRoot: setup.fixture.softwareRoot,
    engineRoot: setup.fixture.engineRoot
  });
  const supervisors = [
    createScreenplayPipelineSupervisor({
      workspace: setup.fixture.workspace,
      runMergeTurn: async (invocation) => ({ operations: validMergeOperations(invocation) })
    }),
    createScreenplayPipelineSupervisor({
      workspace: independentWorkspace,
      runMergeTurn: async (invocation) => ({ operations: validMergeOperations(invocation) })
    })
  ];
  const outcomes = await Promise.allSettled(supervisors.map((supervisor, index) => (
    supervisor.mergeFirstBlock({
      projectId: setup.created.projectId,
      operationId: `concurrent-merge-${index + 1}`,
      expectedPredecessor: null,
      expectedRunFence: setup.frozen.mergeBlocks[0].runFence
    })
  )));

  assert.equal(outcomes.filter(({ status }) => status === 'fulfilled').length, 1);
  assert.deepEqual(outcomes.filter(({ status }) => status === 'rejected')
    .map(({ reason }) => reason.code), ['MERGE_PREDECESSOR_CONFLICT']);
  const winner = outcomes.find(({ status }) => status === 'fulfilled').value;
  assert.deepEqual((await supervisors[0].getStatus({
    projectId: setup.created.projectId
  })).mergeBlocks[0], winner);
});

test('tampering an immutable partition revision fails closed through public reads', async (context) => {
  const setup = await createReadyMergeFixture(context, async (invocation) => ({
    operations: validMergeOperations(invocation)
  }));
  const committed = await setup.merge();
  const project = await setup.fixture.workspace.getProject(setup.created.projectId);
  const storage = currentScreenplayStoragePaths(projectOwnerPath(project.projectRoot, 'screenplay'));
  const revisionPath = join(
    storage.coreferencePartitions,
    'revisions',
    `${committed.partitionRevision}.json`
  );
  const revision = JSON.parse(await readFile(revisionPath, 'utf8'));
  revision.groups[0].candidateIds = ['CAND-TAMPERED'];
  await writeFile(revisionPath, `${JSON.stringify(revision, null, 2)}\n`, 'utf8');

  await assert.rejects(setup.fixture.supervisor.getPartition({
    projectId: setup.created.projectId,
    partitionRevision: committed.partitionRevision
  }), { code: 'MERGE_PARTITION_STATE_INVALID' });
  await assert.rejects(setup.fixture.supervisor.getStatus({
    projectId: setup.created.projectId
  }), { code: 'MERGE_PARTITION_STATE_INVALID' });
});

test('one frozen episode persists five category checkpoints and canonical appearance candidates', async (context) => {
  const invocations = [];
  const screenplay = [
    '第一集 雾港',
    '第1场 仓库',
    '林舟穿黑色风衣走进仓库，守卫们握紧长枪。',
    '第2场 码头',
    '林舟仍穿黑色风衣，灰鲸从雾中浮出。'
  ].join('\n');
  const byteSpan = (text) => {
    const startByte = Buffer.byteLength(screenplay.slice(0, screenplay.indexOf(text)));
    return { startByte, endByte: startByte + Buffer.byteLength(text), text };
  };
  const firstLin = byteSpan('林舟穿黑色风衣');
  const secondLin = byteSpan('林舟仍穿黑色风衣');
  const warehouse = byteSpan('仓库');
  const rifle = byteSpan('长枪');
  const whale = byteSpan('灰鲸');
  const secondSceneStartByte = Buffer.byteLength(screenplay.slice(0, screenplay.indexOf('第2场')));
  const outputs = {
    characters: [
      { proposedName: '林舟', appearanceSetting: '黑色风衣造型', evidence: [secondLin] },
      { proposedName: '林舟', appearanceSetting: '黑色风衣造型', evidence: [firstLin, firstLin] }
    ],
    extras: [],
    scenes: [{ proposedName: '雾港仓库', appearanceSetting: '仓库空间', evidence: [warehouse] }],
    props: [{ proposedName: '守卫长枪', appearanceSetting: '制式长枪', evidence: [rifle] }],
    creatures: [{ proposedName: '灰鲸', appearanceSetting: '雾中形态', evidence: [whale] }]
  };
  const fixture = await createFixture(context, {
    runCategoryTurn: async (invocation) => {
      invocations.push(invocation);
      const sceneFor = (span) => span.startByte < secondSceneStartByte ? 1 : 2;
      return {
        output: {
          episodeIndex: invocation.episodeIndex,
          category: invocation.category,
          sourceFingerprint: invocation.sourceFingerprint,
          candidates: outputs[invocation.category].map((candidate) => ({
            ...candidate,
            evidence: candidate.evidence.map((span) => ({
              sceneIndex: sceneFor(span),
              ...span
            }))
          }))
        },
        toolCalls: []
      };
    }
  });
  const created = await fixture.supervisor.createProject({
    displayName: '单集候选',
    screenplay: { filename: 'episode.txt', buffer: Buffer.from(screenplay) }
  });
  await fixture.supervisor.start({ projectId: created.projectId });

  const extracted = await fixture.supervisor.extractEpisode({
    projectId: created.projectId,
    episodeIndex: 1,
    operationId: 'extract-episode-1'
  });
  const restarted = createScreenplayPipelineSupervisor({ workspace: fixture.workspace });
  const status = await restarted.getStatus({ projectId: created.projectId });

  assert.deepEqual(
    invocations.map(({ category }) => category).sort(),
    [...EPISODE_CANDIDATE_CATEGORIES].sort()
  );
  assert.equal(invocations.every(({ outputSchema, schemaId, schemaSha256, prompt,
    inputFingerprint }) => outputSchema.$id === schemaId
      && /^[a-f0-9]{64}$/u.test(schemaSha256)
      && typeof prompt === 'string' && prompt.endsWith('test prompt\n')
      && /^[a-f0-9]{64}$/u.test(inputFingerprint)), true);
  assert.deepEqual(extracted.checkpoints.map(({ category, status: checkpointStatus }) => ({
    category, status: checkpointStatus
  })), [
    { category: 'characters', status: 'succeeded' },
    { category: 'extras', status: 'succeeded' },
    { category: 'scenes', status: 'succeeded' },
    { category: 'props', status: 'succeeded' },
    { category: 'creatures', status: 'succeeded' }
  ]);
  const character = extracted.candidates.find(({ category }) => category === 'characters');
  assert.equal(character.candidateId, 'CAND-EP0001-CHAR-0001');
  assert.deepEqual(character.evidence.map(({ text }) => text), [
    '林舟穿黑色风衣', '林舟仍穿黑色风衣'
  ]);
  assert.deepEqual(extracted.candidates.map(({ category }) => category), [
    'characters', 'scenes', 'props', 'creatures'
  ]);
  assert.deepEqual(status.extractions, [extracted]);
});

test('one failed category retries on two new threads without rerunning successful checkpoints', async (context) => {
  const calls = [];
  const fixture = await createFixture(context, {
    runCategoryTurn: async (invocation) => {
      const attempt = calls.filter(({ category }) => category === invocation.category).length + 1;
      calls.push({ category: invocation.category, attempt });
      const identity = {
        threadId: `${invocation.category}-thread-${attempt}`,
        turnId: `${invocation.category}-turn-${attempt}`
      };
      if (invocation.category === 'props' && attempt < 3) {
        return {
          ...identity,
          output: {
            episodeIndex: invocation.episodeIndex,
            category: invocation.category,
            sourceFingerprint: invocation.sourceFingerprint,
            candidatez: []
          },
          toolCalls: []
        };
      }
      return {
        ...identity,
        output: {
          episodeIndex: invocation.episodeIndex,
          category: invocation.category,
          sourceFingerprint: invocation.sourceFingerprint,
          candidates: []
        },
        toolCalls: []
      };
    }
  });
  const created = await fixture.supervisor.createProject({
    displayName: '类别有界重试',
    screenplay: {
      filename: 'episode.txt',
      buffer: Buffer.from('第一集 起点\n第1场 客厅\n门铃响起。')
    }
  });
  await fixture.supervisor.start({ projectId: created.projectId });

  await fixture.supervisor.extractEpisode({
    projectId: created.projectId,
    episodeIndex: 1,
    operationId: 'bounded-category-retry'
  });
  const status = await fixture.supervisor.getStatus({ projectId: created.projectId });
  const episode = status.episodeExtractions[0];
  const props = episode.categories.find(({ category }) => category === 'props');

  assert.deepEqual(Object.fromEntries(
    ['characters', 'extras', 'scenes', 'props', 'creatures'].map((category) => [
      category, calls.filter((call) => call.category === category).length
    ])
  ), { characters: 1, extras: 1, scenes: 1, props: 3, creatures: 1 });
  assert.equal(episode.status, 'succeeded');
  assert.equal(episode.mergeReadiness, 'ready_with_candidates');
  assert.deepEqual(props.attempts.map(({ attempt, threadId, turnId, status: attemptStatus }) => ({
    attempt, threadId, turnId, status: attemptStatus
  })), [
    { attempt: 1, threadId: 'props-thread-1', turnId: 'props-turn-1', status: 'failed' },
    { attempt: 2, threadId: 'props-thread-2', turnId: 'props-turn-2', status: 'failed' },
    { attempt: 3, threadId: 'props-thread-3', turnId: 'props-turn-3', status: 'succeeded' }
  ]);
  assert.deepEqual(props.attempts.slice(0, 2).map(({ failure }) => failure), [
    {
      kind: 'structure',
      code: 'EPISODE_AGENT_OUTPUT_INVALID',
      message: '单集 props Agent 输出不符合严格 schema',
      action: 'retry_new_thread'
    },
    {
      kind: 'structure',
      code: 'EPISODE_AGENT_OUTPUT_INVALID',
      message: '单集 props Agent 输出不符合严格 schema',
      action: 'retry_new_thread'
    }
  ]);
  assert.equal(props.checkpoint.status, 'succeeded');
});

test('exact attempt identity is publicly durable before the external turn can finish', async (context) => {
  let releaseTurns;
  let propsStarted;
  const turnGate = new Promise((resolve) => { releaseTurns = resolve; });
  const propsEntered = new Promise((resolve) => { propsStarted = resolve; });
  const fixture = await createFixture(context, {
    runCategoryTurn: async (invocation) => {
      if (invocation.category === 'props') propsStarted();
      await turnGate;
      return {
        output: {
          episodeIndex: invocation.episodeIndex,
          category: invocation.category,
          sourceFingerprint: invocation.sourceFingerprint,
          candidates: []
        },
        toolCalls: []
      };
    }
  });
  const created = await fixture.supervisor.createProject({
    displayName: '执行中身份持久化',
    screenplay: {
      filename: 'episode.txt',
      buffer: Buffer.from('第一集 起点\n第1场 客厅\n门铃响起。')
    }
  });
  await fixture.supervisor.start({ projectId: created.projectId });
  const extraction = fixture.supervisor.extractEpisode({
    projectId: created.projectId,
    episodeIndex: 1,
    operationId: 'durable-active-attempt'
  });
  await propsEntered;

  const independentWorkspace = createSoftwareWorkspace({
    softwareRoot: fixture.softwareRoot,
    engineRoot: fixture.engineRoot
  });
  const activeState = (await createScreenplayPipelineSupervisor({
    workspace: independentWorkspace
  }).getStatus({ projectId: created.projectId })).episodeExtractions[0];
  const props = activeState.categories.find(({ category }) => category === 'props');
  assert.equal(activeState.status, 'running');
  assert.deepEqual(props.attempts, [{
    attempt: 1,
    threadId: 'props-thread-1',
    turnId: 'props-turn-1',
    status: 'running',
    failure: null
  }]);

  releaseTurns();
  await extraction;
});

test('retry exhaustion waits for explicit continue disposition before becoming a failed merge member', async (context) => {
  const attempts = new Map();
  const fixture = await createFixture(context, {
    runCategoryTurn: async (invocation) => {
      const attempt = (attempts.get(invocation.category) ?? 0) + 1;
      attempts.set(invocation.category, attempt);
      const response = {
        threadId: `${invocation.category}-thread-${attempt}`,
        turnId: `${invocation.category}-turn-${attempt}`,
        output: {
          episodeIndex: invocation.episodeIndex,
          category: invocation.category,
          sourceFingerprint: invocation.sourceFingerprint,
          candidates: []
        },
        toolCalls: []
      };
      if (invocation.category === 'props') response.output.candidatez = response.output.candidates;
      if (invocation.category === 'props') delete response.output.candidates;
      return response;
    }
  });
  const created = await fixture.supervisor.createProject({
    displayName: '类别重试耗尽',
    screenplay: {
      filename: 'episode.txt',
      buffer: Buffer.from('第一集 起点\n第1场 客厅\n门铃响起。')
    }
  });
  await fixture.supervisor.start({ projectId: created.projectId });

  const waiting = await fixture.supervisor.extractEpisode({
    projectId: created.projectId,
    episodeIndex: 1,
    operationId: 'exhaust-category-retry'
  });
  const beforeDisposition = await fixture.supervisor.getStatus({ projectId: created.projectId });

  assert.equal(waiting.status, 'waiting_user_disposition');
  assert.equal(waiting.mergeReadiness, 'waiting_user_disposition');
  assert.equal(waiting.disposition, null);
  assert.equal(waiting.categories.find(({ category }) => category === 'props').attempts.length, 3);
  assert.equal(beforeDisposition.extractions, undefined);
  assert.equal(beforeDisposition.episodeExtractions[0].checkpoints.length, 4);
  assert.deepEqual(await fixture.supervisor.extractEpisode({
    projectId: created.projectId,
    episodeIndex: 1,
    operationId: 'exhaust-category-retry'
  }), waiting);
  await assert.rejects(
    fixture.supervisor.extractEpisode({
      projectId: created.projectId,
      episodeIndex: 1,
      operationId: 'conflicting-exhausted-operation'
    }),
    { code: 'EPISODE_EXTRACTION_OPERATION_CONFLICT' }
  );

  const confirmed = await fixture.supervisor.resolveEpisodeFailure({
    projectId: created.projectId,
    episodeIndex: 1,
    operationId: 'confirm-successful-episodes-only',
    disposition: 'continue_with_successful_episodes'
  });
  const restarted = createScreenplayPipelineSupervisor({ workspace: fixture.workspace });
  const recovered = (await restarted.getStatus({ projectId: created.projectId })).episodeExtractions[0];

  assert.equal(confirmed.status, 'failed_confirmed');
  assert.equal(confirmed.mergeReadiness, 'ready_as_failed_member');
  assert.deepEqual(confirmed.disposition, {
    kind: 'continue_with_successful_episodes',
    operationId: 'confirm-successful-episodes-only'
  });
  assert.deepEqual(recovered, confirmed);
  assert.equal((await restarted.getStatus({ projectId: created.projectId })).extractions, undefined);
});

test('scheduler repairs exhausted evidence validation once and continues into merge blocks', async (context) => {
  const attempts = new Map();
  const fixture = await createFixture(context, {
    runCategoryTurn: async (invocation) => {
      const attempt = (attempts.get(invocation.category) ?? 0) + 1;
      attempts.set(invocation.category, attempt);
      const invalidEvidence = invocation.category === 'characters' && attempt <= 3;
      return {
        output: {
          episodeIndex: invocation.episodeIndex,
          category: invocation.category,
          sourceFingerprint: invocation.sourceFingerprint,
          candidates: invalidEvidence ? [{
            proposedName: '林默',
            appearanceSetting: '',
            evidence: [{ sceneIndex: 1, text: '不存在的原文' }]
          }] : []
        },
        toolCalls: []
      };
    },
    runMergeTurn: async () => ({ operations: [] })
  });
  const created = await fixture.supervisor.createProject({
    displayName: '证据定位自动补救',
    screenplay: {
      filename: 'episode.txt',
      buffer: Buffer.from('第一集 起点\n第1场 客厅\n林默推门走进客厅。')
    }
  });
  await fixture.supervisor.start({ projectId: created.projectId });

  const exhausted = await fixture.supervisor.extractEpisode({
    projectId: created.projectId,
    episodeIndex: 1,
    operationId: 'repair-evidence-contract'
  });
  assert.equal(exhausted.status, 'waiting_user_disposition');
  assert.equal(exhausted.categories.find(({ category }) => category === 'characters').attempts.length, 3);

  const project = await fixture.workspace.getProject(created.projectId);
  const journalPath = join(
    currentScreenplayStoragePaths(projectOwnerPath(project.projectRoot, 'screenplay')).coreferenceCandidates,
    '.episode-extractions',
    '第0001集.json'
  );
  const legacyJournal = JSON.parse(await readFile(journalPath, 'utf8'));
  for (const category of legacyJournal.categories.filter(({ status }) => status === 'succeeded')) {
    const legacySchema = legacyEpisodeCandidateOutputSchemaV2({
      episodeIndex: 1,
      category: category.category,
      sourceFingerprint: legacyJournal.sourceFingerprint
    });
    category.checkpoint.schemaId = legacySchema.$id;
    category.checkpoint.schemaSha256 = jsonSha256(legacySchema);
  }
  for (const checkpoint of legacyJournal.checkpoints) {
    const legacySchema = legacyEpisodeCandidateOutputSchemaV2({
      episodeIndex: 1,
      category: checkpoint.category,
      sourceFingerprint: legacyJournal.sourceFingerprint
    });
    checkpoint.schemaId = legacySchema.$id;
    checkpoint.schemaSha256 = jsonSha256(legacySchema);
  }
  await writeFile(journalPath, `${JSON.stringify(legacyJournal)}\n`, 'utf8');

  const scheduled = await fixture.supervisor.runScheduler({
    projectId: created.projectId,
    operationId: 'schedule-evidence-contract-repair'
  });
  const status = await fixture.supervisor.getStatus({ projectId: created.projectId });

  assert.equal(attempts.get('characters'), 4);
  assert.equal(scheduled.maximumActiveEpisodes, 1);
  assert.equal(status.episodeExtractions[0].status, 'succeeded');
  assert.equal(status.mergeBlocks[0].status, 'committed');
});

test('restart recovery preserves exhausted attempts and cancel disposition is idempotent and conflicting', async (context) => {
  let callCount = 0;
  const fixture = await createFixture(context, {
    runCategoryTurn: async (invocation) => {
      callCount += 1;
      const attempt = invocation.attempt;
      const response = {
        threadId: `${invocation.category}-thread-${attempt}`,
        turnId: `${invocation.category}-turn-${attempt}`,
        output: {
          episodeIndex: invocation.episodeIndex,
          category: invocation.category,
          sourceFingerprint: invocation.sourceFingerprint,
          candidates: []
        },
        toolCalls: []
      };
      if (invocation.category === 'scenes') response.toolCalls.push({ name: 'forbidden' });
      return response;
    }
  });
  const created = await fixture.supervisor.createProject({
    displayName: '失败恢复后取消',
    screenplay: {
      filename: 'episode.txt',
      buffer: Buffer.from('第一集 起点\n第1场 客厅\n门铃响起。')
    }
  });
  await fixture.supervisor.start({ projectId: created.projectId });
  await fixture.supervisor.extractEpisode({
    projectId: created.projectId,
    episodeIndex: 1,
    operationId: 'recover-exhausted-operation'
  });
  const callsBeforeRestart = callCount;
  const restarted = createScreenplayPipelineSupervisor({ workspace: fixture.workspace });

  const recovered = await restarted.recoverEpisode({
    projectId: created.projectId,
    episodeIndex: 1,
    operationId: 'recover-exhausted-operation'
  });
  const cancelled = await restarted.resolveEpisodeFailure({
    projectId: created.projectId,
    episodeIndex: 1,
    operationId: 'cancel-failed-episode',
    disposition: 'cancel'
  });

  assert.equal(callCount, callsBeforeRestart);
  assert.equal(recovered.status, 'waiting_user_disposition');
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.mergeReadiness, 'not_mergeable');
  assert.deepEqual(await restarted.resolveEpisodeFailure({
    projectId: created.projectId,
    episodeIndex: 1,
    operationId: 'cancel-failed-episode',
    disposition: 'cancel'
  }), cancelled);
  await assert.rejects(
    restarted.resolveEpisodeFailure({
      projectId: created.projectId,
      episodeIndex: 1,
      operationId: 'continue-after-cancel',
      disposition: 'continue_with_successful_episodes'
    }),
    { code: 'EPISODE_DISPOSITION_OPERATION_CONFLICT' }
  );
  assert.equal(
    (await restarted.getStatus({ projectId: created.projectId })).episodeExtractions[0].mergeReadiness,
    'not_mergeable'
  );
});

test('outcome unknown reconciles the exact thread and turn after restart without blind replay', async (context) => {
  let turnCalls = 0;
  const fixture = await createFixture(context, {
    categoryAttemptIdentity: (invocation) => invocation.category === 'props'
      ? { threadId: 'props-uncertain-thread', turnId: 'props-uncertain-turn' }
      : {
          threadId: `${invocation.category}-thread-${invocation.attempt}`,
          turnId: `${invocation.category}-turn-${invocation.attempt}`
        },
    runCategoryTurn: async (invocation) => {
      turnCalls += 1;
      if (invocation.category === 'props') {
        throw Object.assign(new Error('turn completion response was lost'), {
          code: 'APP_SERVER_REQUEST_TIMEOUT',
          outcomeUnknown: true,
          threadId: 'props-uncertain-thread',
          turnId: 'props-uncertain-turn'
        });
      }
      return {
        threadId: `${invocation.category}-thread-1`,
        turnId: `${invocation.category}-turn-1`,
        output: {
          episodeIndex: invocation.episodeIndex,
          category: invocation.category,
          sourceFingerprint: invocation.sourceFingerprint,
          candidates: []
        },
        toolCalls: []
      };
    },
    reconcileCategoryTurn: async () => ({ status: 'unknown' })
  });
  const created = await fixture.supervisor.createProject({
    displayName: '未知结果精确对账',
    screenplay: {
      filename: 'episode.txt',
      buffer: Buffer.from('第一集 起点\n第1场 客厅\n门铃响起。')
    }
  });
  await fixture.supervisor.start({ projectId: created.projectId });

  const uncertain = await fixture.supervisor.extractEpisode({
    projectId: created.projectId,
    episodeIndex: 1,
    operationId: 'reconcile-unknown-outcome'
  });
  const reconciliationCalls = [];
  const restarted = createScreenplayPipelineSupervisor({
    workspace: fixture.workspace,
    runCategoryTurn: async () => {
      turnCalls += 1;
      throw new Error('must not blindly replay an uncertain turn');
    },
    reconcileCategoryTurn: async (invocation) => {
      reconciliationCalls.push(invocation);
      return {
        status: 'succeeded',
        threadId: invocation.threadId,
        turnId: invocation.turnId,
        output: {
          episodeIndex: invocation.episodeIndex,
          category: invocation.category,
          sourceFingerprint: invocation.sourceFingerprint,
          candidates: []
        },
        toolCalls: []
      };
    }
  });
  const recovered = await restarted.recoverEpisode({
    projectId: created.projectId,
    episodeIndex: 1,
    operationId: 'reconcile-unknown-outcome'
  });
  const status = await restarted.getStatus({ projectId: created.projectId });
  const props = status.episodeExtractions[0].categories.find(({ category }) => category === 'props');

  assert.equal(uncertain.status, 'reconciling_outcome');
  assert.equal(uncertain.mergeReadiness, 'not_ready');
  assert.equal(uncertain.categories.find(({ category }) => category === 'props').attempts.length, 1);
  assert.equal(
    uncertain.categories.find(({ category }) => category === 'props').attempts[0].failure.action,
    'reconcile_exact_turn'
  );
  assert.equal(recovered.status, 'succeeded');
  assert.equal(turnCalls, 5);
  assert.deepEqual(reconciliationCalls.map(({ threadId, turnId, attempt }) => ({
    threadId, turnId, attempt
  })), [{
    threadId: 'props-uncertain-thread',
    turnId: 'props-uncertain-turn',
    attempt: 1
  }]);
  assert.deepEqual(props.attempts.map(({ status: attemptStatus, threadId, turnId }) => ({
    status: attemptStatus, threadId, turnId
  })), [{
    status: 'succeeded',
    threadId: 'props-uncertain-thread',
    turnId: 'props-uncertain-turn'
  }]);
  assert.equal(props.checkpoint.status, 'succeeded');
});

test('invalid reconciled success is classified and retried on a new thread', async (context) => {
  const fixture = await createFixture(context, {
    categoryAttemptIdentity: (invocation) => invocation.category === 'props'
      ? { threadId: 'props-invalid-reconcile-thread', turnId: 'props-invalid-reconcile-turn' }
      : {
          threadId: `${invocation.category}-thread-${invocation.attempt}`,
          turnId: `${invocation.category}-turn-${invocation.attempt}`
        },
    runCategoryTurn: async (invocation) => {
      if (invocation.category === 'props') {
        throw Object.assign(new Error('completion response was lost'), {
          code: 'APP_SERVER_REQUEST_TIMEOUT',
          outcomeUnknown: true
        });
      }
      return {
        output: {
          episodeIndex: invocation.episodeIndex,
          category: invocation.category,
          sourceFingerprint: invocation.sourceFingerprint,
          candidates: []
        },
        toolCalls: []
      };
    },
    reconcileCategoryTurn: async () => ({ status: 'unknown' })
  });
  const created = await fixture.supervisor.createProject({
    displayName: '对账载荷仍需校验',
    screenplay: {
      filename: 'episode.txt',
      buffer: Buffer.from('第一集 起点\n第1场 客厅\n门铃响起。')
    }
  });
  await fixture.supervisor.start({ projectId: created.projectId });
  await fixture.supervisor.extractEpisode({
    projectId: created.projectId,
    episodeIndex: 1,
    operationId: 'invalid-reconciled-success'
  });

  const retryInvocations = [];
  const restarted = createScreenplayPipelineSupervisor({
    workspace: fixture.workspace,
    reconcileCategoryTurn: async (invocation) => ({
      status: 'succeeded',
      threadId: invocation.threadId,
      turnId: invocation.turnId,
      output: {
        episodeIndex: invocation.episodeIndex,
        category: invocation.category,
        sourceFingerprint: invocation.sourceFingerprint,
        candidatez: []
      },
      toolCalls: []
    }),
    runCategoryTurn: async (invocation) => {
      retryInvocations.push(invocation);
      const identity = {
        threadId: `${invocation.category}-retry-thread-${invocation.attempt}`,
        turnId: `${invocation.category}-retry-turn-${invocation.attempt}`
      };
      await invocation.recordAttemptIdentity(identity);
      return {
        ...identity,
        output: {
          episodeIndex: invocation.episodeIndex,
          category: invocation.category,
          sourceFingerprint: invocation.sourceFingerprint,
          candidates: []
        },
        toolCalls: []
      };
    }
  });
  const recovered = await restarted.recoverEpisode({
    projectId: created.projectId,
    episodeIndex: 1,
    operationId: 'invalid-reconciled-success'
  });
  const props = (await restarted.getStatus({
    projectId: created.projectId
  })).episodeExtractions[0].categories.find(({ category }) => category === 'props');

  assert.equal(recovered.status, 'succeeded');
  assert.deepEqual(retryInvocations.map(({ category, attempt }) => ({ category, attempt })), [
    { category: 'props', attempt: 2 }
  ]);
  assert.deepEqual(props.attempts.map(({ status, failure, threadId }) => ({
    status,
    kind: failure?.kind ?? null,
    action: failure?.action ?? null,
    threadId
  })), [{
    status: 'failed',
    kind: 'structure',
    action: 'retry_new_thread',
    threadId: 'props-invalid-reconcile-thread'
  }, {
    status: 'succeeded',
    kind: null,
    action: null,
    threadId: 'props-retry-thread-2'
  }]);
});

test('structure semantic and proven timeout failures explicitly retry on new threads', async (context) => {
  const counts = new Map();
  const fixture = await createFixture(context, {
    runCategoryTurn: async (invocation) => {
      const attempt = (counts.get(invocation.category) ?? 0) + 1;
      counts.set(invocation.category, attempt);
      const identity = {
        threadId: `${invocation.category}-thread-${attempt}`,
        turnId: `${invocation.category}-turn-${attempt}`
      };
      if (attempt === 1 && invocation.category === 'props') {
        throw Object.assign(new Error('known timeout before a result was produced'), {
          code: 'APP_SERVER_REQUEST_TIMEOUT',
          outcomeUnknown: false,
          ...identity
        });
      }
      const output = {
        episodeIndex: invocation.episodeIndex,
        category: invocation.category,
        sourceFingerprint: invocation.sourceFingerprint,
        candidates: []
      };
      if (attempt === 1 && invocation.category === 'characters') {
        output.candidatez = output.candidates;
        delete output.candidates;
      }
      if (attempt === 1 && invocation.category === 'scenes') {
        output.candidates = [{
          proposedName: '越界场景',
          appearanceSetting: '不可信形态',
          evidence: [{ sceneIndex: 1, startByte: 0, endByte: 3, text: '第一' }]
        }];
      }
      return { ...identity, output, toolCalls: [] };
    }
  });
  const created = await fixture.supervisor.createProject({
    displayName: '失败类型分流',
    screenplay: {
      filename: 'episode.txt',
      buffer: Buffer.from('第一集 起点\n第1场 客厅\n门铃响起。')
    }
  });
  await fixture.supervisor.start({ projectId: created.projectId });
  await fixture.supervisor.extractEpisode({
    projectId: created.projectId,
    episodeIndex: 1,
    operationId: 'route-category-failures'
  });
  const episode = (await fixture.supervisor.getStatus({
    projectId: created.projectId
  })).episodeExtractions[0];
  const failures = Object.fromEntries(episode.categories
    .filter(({ category }) => ['characters', 'scenes', 'props'].includes(category))
    .map(({ category, attempts: categoryAttempts }) => [category, categoryAttempts[0].failure]));

  assert.deepEqual(Object.fromEntries(counts), {
    characters: 2,
    extras: 1,
    scenes: 2,
    props: 2,
    creatures: 1
  });
  assert.deepEqual(Object.fromEntries(Object.entries(failures).map(([category, failure]) => [
    category, { kind: failure.kind, action: failure.action }
  ])), {
    characters: { kind: 'structure', action: 'retry_new_thread' },
    scenes: { kind: 'semantic', action: 'retry_new_thread' },
    props: { kind: 'timeout', action: 'retry_new_thread' }
  });
  assert.equal(episode.status, 'succeeded');
});

test('a retry that reuses the failed thread is rejected instead of consuming another attempt', async (context) => {
  const fixture = await createFixture(context, {
    categoryAttemptIdentity: (invocation) => ({
      threadId: invocation.category === 'props'
        ? 'props-reused-thread'
        : `${invocation.category}-thread-${invocation.attempt}`,
      turnId: `${invocation.category}-turn-${invocation.attempt}`
    }),
    runCategoryTurn: async (invocation) => {
      const response = {
        threadId: invocation.category === 'props'
          ? 'props-reused-thread'
          : `${invocation.category}-thread-${invocation.attempt}`,
        turnId: `${invocation.category}-turn-${invocation.attempt}`,
        output: {
          episodeIndex: invocation.episodeIndex,
          category: invocation.category,
          sourceFingerprint: invocation.sourceFingerprint,
          candidates: []
        },
        toolCalls: []
      };
      if (invocation.category === 'props' && invocation.attempt === 1) {
        response.output.candidatez = response.output.candidates;
        delete response.output.candidates;
      }
      return response;
    }
  });
  const created = await fixture.supervisor.createProject({
    displayName: '拒绝复用 retry thread',
    screenplay: {
      filename: 'episode.txt',
      buffer: Buffer.from('第一集 起点\n第1场 客厅\n门铃响起。')
    }
  });
  await fixture.supervisor.start({ projectId: created.projectId });

  await assert.rejects(
    fixture.supervisor.extractEpisode({
      projectId: created.projectId,
      episodeIndex: 1,
      operationId: 'reject-reused-thread'
    }),
    { code: 'EPISODE_CATEGORY_THREAD_REUSED' }
  );
  const props = (await fixture.supervisor.getStatus({
    projectId: created.projectId
  })).episodeExtractions[0].categories.find(({ category }) => category === 'props');
  assert.equal(props.attempts.length, 1);
  assert.equal(props.attempts[0].threadId, 'props-reused-thread');
});

test('episode extraction replays the same operation after restart and rejects a conflicting operation', async (context) => {
  let callCount = 0;
  const fixture = await createFixture(context, {
    runCategoryTurn: async ({ episodeIndex, category, sourceFingerprint }) => {
      callCount += 1;
      return {
        output: { episodeIndex, category, sourceFingerprint, candidates: [] },
        toolCalls: []
      };
    }
  });
  const created = await fixture.supervisor.createProject({
    displayName: '幂等单集',
    screenplay: {
      filename: 'episode.txt',
      buffer: Buffer.from('第一集 起点\n第1场 客厅\n门铃响起。')
    }
  });
  await fixture.supervisor.start({ projectId: created.projectId });
  const first = await fixture.supervisor.extractEpisode({
    projectId: created.projectId,
    episodeIndex: 1,
    operationId: 'stable-operation'
  });
  const restarted = createScreenplayPipelineSupervisor({ workspace: fixture.workspace });

  assert.deepEqual(await restarted.extractEpisode({
    projectId: created.projectId,
    episodeIndex: 1,
    operationId: 'stable-operation'
  }), first);
  assert.equal(callCount, 5);
  await assert.rejects(
    restarted.extractEpisode({
      projectId: created.projectId,
      episodeIndex: 1,
      operationId: 'conflicting-operation'
    }),
    { code: 'EPISODE_EXTRACTION_OPERATION_CONFLICT' }
  );
  assert.deepEqual((await restarted.getStatus({ projectId: created.projectId })).extractions, [first]);
});

test('recovery closes the crash window after immutable result publication without rerunning turns', async (context) => {
  let callCount = 0;
  const fixture = await createFixture(context, {
    runCategoryTurn: async ({ episodeIndex, category, sourceFingerprint }) => {
      callCount += 1;
      return {
        output: { episodeIndex, category, sourceFingerprint, candidates: [] },
        toolCalls: []
      };
    }
  });
  const created = await fixture.supervisor.createProject({
    displayName: '结果发布后恢复',
    screenplay: {
      filename: 'episode.txt',
      buffer: Buffer.from('第一集 起点\n第1场 客厅\n门铃响起。')
    }
  });
  await fixture.supervisor.start({ projectId: created.projectId });
  await fixture.supervisor.extractEpisode({
    projectId: created.projectId,
    episodeIndex: 1,
    operationId: 'recover-after-result-publication'
  });
  const project = await fixture.workspace.getProject(created.projectId);
  const storage = currentScreenplayStoragePaths(projectOwnerPath(project.projectRoot, 'screenplay'));
  const journalPath = join(
    storage.coreferenceCandidates,
    '.episode-extractions',
    '第0001集.json'
  );
  const interrupted = JSON.parse(await readFile(journalPath, 'utf8'));
  interrupted.status = 'running';
  interrupted.mergeReadiness = 'not_ready';
  await writeFile(journalPath, `${JSON.stringify(interrupted)}\n`, 'utf8');
  const restarted = createScreenplayPipelineSupervisor({ workspace: fixture.workspace });

  await restarted.recoverEpisode({
    projectId: created.projectId,
    episodeIndex: 1,
    operationId: 'recover-after-result-publication'
  });
  const recovered = (await restarted.getStatus({ projectId: created.projectId })).episodeExtractions[0];

  assert.equal(callCount, 5);
  assert.equal(recovered.status, 'succeeded');
  assert.equal(recovered.mergeReadiness, 'ready_with_candidates');
});

test('episode extraction rejects invalid indexes and changed frozen sources before any Agent turn', async (context) => {
  let callCount = 0;
  const fixture = await createFixture(context, {
    runCategoryTurn: async ({ episodeIndex, category, sourceFingerprint }) => {
      callCount += 1;
      return {
        output: { episodeIndex, category, sourceFingerprint, candidates: [] },
        toolCalls: []
      };
    }
  });
  const original = '第一集 起点\n第1场 客厅\n门铃响起。';
  const created = await fixture.supervisor.createProject({
    displayName: '冻结换稿拒绝',
    screenplay: { filename: 'episode.txt', buffer: Buffer.from(original) }
  });
  await fixture.supervisor.start({ projectId: created.projectId });

  await assert.rejects(
    fixture.supervisor.extractEpisode({
      projectId: created.projectId,
      episodeIndex: 2,
      operationId: 'missing-episode'
    }),
    { code: 'EPISODE_NOT_FOUND' }
  );
  const project = await fixture.workspace.getProject(created.projectId);
  await writeFile(join(project.screenplayRoot, 'episode.txt'), `${original}\n换稿。`, 'utf8');
  await assert.rejects(
    fixture.supervisor.extractEpisode({
      projectId: created.projectId,
      episodeIndex: 1,
      operationId: 'changed-source'
    }),
    { code: 'SCREENPLAY_SOURCE_CHANGED' }
  );
  assert.equal(callCount, 0);
  assert.equal((await fixture.supervisor.getStatus({ projectId: created.projectId })).extractions, undefined);
});

test('overlapping operations conflict across Supervisor instances before another fan-out', async (context) => {
  let releaseTurns;
  let allTurnsStarted;
  let peerTurnStarted;
  let callCount = 0;
  const turnGate = new Promise((resolve) => { releaseTurns = resolve; });
  const started = new Promise((resolve) => { allTurnsStarted = resolve; });
  const peerStarted = new Promise((resolve) => { peerTurnStarted = resolve; });
  const fixture = await createFixture(context, {
    runCategoryTurn: async ({ episodeIndex, category, sourceFingerprint }) => {
      callCount += 1;
      if (callCount === 5) allTurnsStarted();
      await turnGate;
      return {
        output: { episodeIndex, category, sourceFingerprint, candidates: [] },
        toolCalls: []
      };
    }
  });
  const created = await fixture.supervisor.createProject({
    displayName: '并发幂等单集',
    screenplay: {
      filename: 'episode.txt',
      buffer: Buffer.from('第一集 起点\n第1场 客厅\n门铃响起。')
    }
  });
  await fixture.supervisor.start({ projectId: created.projectId });
  const peer = createScreenplayPipelineSupervisor({
    workspace: fixture.workspace,
    runCategoryTurn: async ({ episodeIndex, category, sourceFingerprint, attempt }) => {
      callCount += 1;
      peerTurnStarted();
      await turnGate;
      return {
        threadId: `peer-${category}-thread-${attempt}`,
        turnId: `peer-${category}-turn-${attempt}`,
        output: { episodeIndex, category, sourceFingerprint, candidates: [] },
        toolCalls: []
      };
    }
  });
  const first = fixture.supervisor.extractEpisode({
    projectId: created.projectId, episodeIndex: 1, operationId: 'shared-operation'
  });
  await started;
  const conflict = peer.extractEpisode({
    projectId: created.projectId, episodeIndex: 1, operationId: 'other-operation'
  });
  const conflictOutcome = await Promise.race([
    conflict.then(
      () => ({ kind: 'resolved' }),
      (error) => ({ kind: 'rejected', code: error?.code })
    ),
    peerStarted.then(() => ({ kind: 'peer-turn-started' }))
  ]);
  assert.deepEqual(conflictOutcome, {
    kind: 'rejected', code: 'EPISODE_EXTRACTION_OPERATION_CONFLICT'
  });
  releaseTurns();

  await first;
  await conflict.catch(() => {});
  assert.equal(callCount, 5);
});

test('episode claim lets only one independent workspace operation fan out and commit', async (context) => {
  let releaseTurns;
  let allTurnsStarted;
  let callCount = 0;
  const turnGate = new Promise((resolve) => { releaseTurns = resolve; });
  const started = new Promise((resolve) => { allTurnsStarted = resolve; });
  const categoryAttemptIdentity = ({ operationId, category, attempt }) => ({
    threadId: `${operationId}-${category}-thread-${attempt}`,
    turnId: `${operationId}-${category}-turn-${attempt}`
  });
  const runCategoryTurn = async (invocation) => {
    const { episodeIndex, category, sourceFingerprint } = invocation;
    callCount += 1;
    const identity = categoryAttemptIdentity(invocation);
    await invocation.recordAttemptIdentity(identity);
    if (callCount === 5) allTurnsStarted();
    await turnGate;
    return {
      ...identity,
      output: { episodeIndex, category, sourceFingerprint, candidates: [] },
      toolCalls: []
    };
  };
  const fixture = await createFixture(context, { runCategoryTurn, categoryAttemptIdentity });
  const created = await fixture.supervisor.createProject({
    displayName: '独占发布单集',
    screenplay: {
      filename: 'episode.txt',
      buffer: Buffer.from('第一集 起点\n第1场 客厅\n门铃响起。')
    }
  });
  await fixture.supervisor.start({ projectId: created.projectId });
  const independentWorkspace = createSoftwareWorkspace({
    softwareRoot: fixture.softwareRoot,
    engineRoot: fixture.engineRoot
  });
  const peer = createScreenplayPipelineSupervisor({
    workspace: independentWorkspace,
    runCategoryTurn
  });
  const attempts = [
    fixture.supervisor.extractEpisode({
      projectId: created.projectId, episodeIndex: 1, operationId: 'publisher-a'
    }),
    peer.extractEpisode({
      projectId: created.projectId, episodeIndex: 1, operationId: 'publisher-b'
    })
  ];
  const settledPromise = Promise.allSettled(attempts);
  await started;
  releaseTurns();
  const settled = await settledPromise;

  assert.equal(settled.filter(({ status }) => status === 'fulfilled').length, 1);
  assert.deepEqual(
    settled.filter(({ status }) => status === 'rejected').map(({ reason }) => reason?.code),
    ['EPISODE_EXTRACTION_OPERATION_CONFLICT']
  );
  assert.equal(callCount, 5);
  const committed = settled.find(({ status }) => status === 'fulfilled').value;
  assert.deepEqual(
    (await fixture.supervisor.getStatus({ projectId: created.projectId })).extractions,
    [committed]
  );
});

test('public status rejects persisted candidates that no longer bind to the frozen document', async (context) => {
  const screenplay = '第一集 起点\n第1场 客厅\n门铃响起。';
  const startByte = Buffer.byteLength(screenplay.slice(0, screenplay.indexOf('门铃')));
  const fixture = await createFixture(context, {
    runCategoryTurn: async ({ episodeIndex, category, sourceFingerprint }) => ({
      output: {
        episodeIndex,
        category,
        sourceFingerprint,
        candidates: category === 'props' ? [{
          proposedName: '门铃',
          appearanceSetting: '黄铜门铃',
          evidence: [{
            sceneIndex: 1,
            startByte,
            endByte: startByte + Buffer.byteLength('门铃'),
            text: '门铃'
          }]
        }] : []
      },
      toolCalls: []
    })
  });
  const created = await fixture.supervisor.createProject({
    displayName: '持久候选复验',
    screenplay: { filename: 'episode.txt', buffer: Buffer.from(screenplay) }
  });
  await fixture.supervisor.start({ projectId: created.projectId });
  await fixture.supervisor.extractEpisode({
    projectId: created.projectId,
    episodeIndex: 1,
    operationId: 'persisted-validation'
  });
  const project = await fixture.workspace.getProject(created.projectId);
  const storage = currentScreenplayStoragePaths(projectOwnerPath(project.projectRoot, 'screenplay'));
  const target = join(storage.coreferenceCandidates, '第0001集.json');
  const original = JSON.parse(await readFile(target, 'utf8'));

  const forgedEvidence = structuredClone(original);
  forgedEvidence.candidates[0].evidence[0].text = '伪造';
  await writeFile(target, `${JSON.stringify(forgedEvidence)}\n`, 'utf8');
  await assert.rejects(
    fixture.supervisor.getStatus({ projectId: created.projectId }),
    { code: 'EPISODE_CANDIDATE_STATE_INVALID' }
  );

  const wrongCount = structuredClone(original);
  wrongCount.checkpoints.find(({ category }) => category === 'props').candidateCount = 2;
  await writeFile(target, `${JSON.stringify(wrongCount)}\n`, 'utf8');
  await assert.rejects(
    fixture.supervisor.getStatus({ projectId: created.projectId }),
    { code: 'EPISODE_CANDIDATE_STATE_INVALID' }
  );

  const staleSource = structuredClone(original);
  staleSource.sourceFingerprint = 'b'.repeat(64);
  for (const checkpoint of staleSource.checkpoints) checkpoint.sourceFingerprint = 'b'.repeat(64);
  for (const candidate of staleSource.candidates) candidate.sourceFingerprint = 'b'.repeat(64);
  await writeFile(target, `${JSON.stringify(staleSource)}\n`, 'utf8');
  await assert.rejects(
    fixture.supervisor.getStatus({ projectId: created.projectId }),
    { code: 'EPISODE_CANDIDATE_STATE_INVALID' }
  );
});

test('strict Agent and evidence failures exhaust without forging a category checkpoint or final result', async (context) => {
  const screenplay = '第一集 起点\n第1场 客厅\n门铃响起。';
  const startByte = Buffer.byteLength(screenplay.slice(0, screenplay.indexOf('门铃')));
  const validCandidate = {
    proposedName: '门铃',
    appearanceSetting: '黄铜门铃',
    evidence: [{
      sceneIndex: 1,
      startByte,
      endByte: startByte + Buffer.byteLength('门铃'),
      text: '门铃'
    }]
  };
  const invalidCases = [
    ['renamed key', ({ episodeIndex, category, sourceFingerprint }) => ({
      output: { episodeIndex, category, sourceFingerprint, candidatez: [] }, toolCalls: []
    }), 'EPISODE_AGENT_OUTPUT_INVALID'],
    ['missing key', ({ episodeIndex, category, sourceFingerprint }) => ({
      output: { episodeIndex, category, sourceFingerprint }, toolCalls: []
    }), 'EPISODE_AGENT_OUTPUT_INVALID'],
    ['wrong type', ({ episodeIndex, category, sourceFingerprint }) => ({
      output: { episodeIndex, category, sourceFingerprint, candidates: {} }, toolCalls: []
    }), 'EPISODE_AGENT_OUTPUT_INVALID'],
    ['extra property', ({ episodeIndex, category, sourceFingerprint }) => ({
      output: { episodeIndex, category, sourceFingerprint, candidates: [], extra: true }, toolCalls: []
    }), 'EPISODE_AGENT_OUTPUT_INVALID'],
    ['formal id', ({ episodeIndex, category, sourceFingerprint }) => ({
      output: {
        episodeIndex, category, sourceFingerprint,
        candidates: [{ ...validCandidate, assetId: 'CHAR-001' }]
      },
      toolCalls: []
    }), 'EPISODE_AGENT_OUTPUT_INVALID'],
    ['tool call', ({ episodeIndex, category, sourceFingerprint }) => ({
      output: { episodeIndex, category, sourceFingerprint, candidates: [] },
      toolCalls: [{ name: 'read_file' }]
    }), 'EPISODE_AGENT_TOOL_CALL_REJECTED'],
    ['forged evidence', ({ episodeIndex, category, sourceFingerprint }) => ({
      output: {
        episodeIndex, category, sourceFingerprint,
        candidates: [{
          ...validCandidate,
          evidence: [{ ...validCandidate.evidence[0], text: '伪造文本' }]
        }]
      },
      toolCalls: []
    }), 'EPISODE_CANDIDATE_EVIDENCE_INVALID'],
    ['boundary failure', () => { throw new Error('app server unavailable'); },
      'EPISODE_CATEGORY_EXTRACTION_FAILED']
  ];

  for (const [label, invalidResponse, expectedCode] of invalidCases) {
    const fixture = await createFixture(context, {
      runCategoryTurn: async (invocation) => {
        if (invocation.category === 'characters') return invalidResponse(invocation);
        return {
          output: {
            episodeIndex: invocation.episodeIndex,
            category: invocation.category,
            sourceFingerprint: invocation.sourceFingerprint,
            candidates: []
          },
          toolCalls: []
        };
      }
    });
    const created = await fixture.supervisor.createProject({
      displayName: `严格拒绝-${label}`,
      screenplay: { filename: 'episode.txt', buffer: Buffer.from(screenplay) }
    });
    await fixture.supervisor.start({ projectId: created.projectId });

    const waiting = await fixture.supervisor.extractEpisode({
      projectId: created.projectId,
      episodeIndex: 1,
      operationId: `invalid-${label.replaceAll(' ', '-')}`
    });
    const status = await fixture.supervisor.getStatus({ projectId: created.projectId });
    const characters = waiting.categories.find(({ category }) => category === 'characters');

    assert.equal(waiting.status, 'waiting_user_disposition', label);
    assert.equal(status.extractions, undefined, label);
    assert.equal(waiting.checkpoints.length, 4, label);
    assert.equal(characters.checkpoint, null, label);
    assert.deepEqual(characters.candidates, [], label);
    assert.deepEqual(characters.attempts.map(({ failure }) => failure.code), [
      expectedCode, expectedCode, expectedCode
    ], label);
    assert.equal(characters.attempts.at(-1).failure.action, 'retry_exhausted', label);
  }
});

test('restart status revalidates successful category checkpoints inside a failed episode journal', async (context) => {
  const fixture = await createFixture(context, {
    runCategoryTurn: async (invocation) => {
      const response = {
        threadId: `${invocation.category}-thread-${invocation.attempt}`,
        turnId: `${invocation.category}-turn-${invocation.attempt}`,
        output: {
          episodeIndex: invocation.episodeIndex,
          category: invocation.category,
          sourceFingerprint: invocation.sourceFingerprint,
          candidates: []
        },
        toolCalls: []
      };
      if (invocation.category === 'creatures') response.toolCalls.push({ name: 'forbidden' });
      return response;
    }
  });
  const created = await fixture.supervisor.createProject({
    displayName: '失败集 checkpoint 复验',
    screenplay: {
      filename: 'episode.txt',
      buffer: Buffer.from('第一集 起点\n第1场 客厅\n门铃响起。')
    }
  });
  await fixture.supervisor.start({ projectId: created.projectId });
  await fixture.supervisor.extractEpisode({
    projectId: created.projectId,
    episodeIndex: 1,
    operationId: 'revalidate-partial-checkpoints'
  });
  const project = await fixture.workspace.getProject(created.projectId);
  const storage = currentScreenplayStoragePaths(projectOwnerPath(project.projectRoot, 'screenplay'));
  const journalPath = join(
    storage.coreferenceCandidates,
    '.episode-extractions',
    '第0001集.json'
  );
  const forged = JSON.parse(await readFile(journalPath, 'utf8'));
  forged.categories.find(({ category }) => category === 'characters')
    .checkpoint.inputFingerprint = 'f'.repeat(64);
  await writeFile(journalPath, `${JSON.stringify(forged)}\n`, 'utf8');

  await assert.rejects(
    createScreenplayPipelineSupervisor({ workspace: fixture.workspace }).getStatus({
      projectId: created.projectId
    }),
    { code: 'EPISODE_EXTRACTION_STATE_INVALID' }
  );
});

const treeContents = async (root) => {
  const values = [];
  const visit = async (directory, prefix = '') => {
    for (const entry of (await readdir(directory, { withFileTypes: true }))
      .sort((left, right) => left.name.localeCompare(right.name))) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        values.push(`d:${relative}`);
        await visit(join(directory, entry.name), relative);
      } else {
        values.push(`f:${relative}:${await readFile(join(directory, entry.name), 'utf8')}`);
      }
    }
  };
  await visit(root);
  return values;
};

test('TXT screenplay creates a layout v4 project with traceable episode and scene spans', async (context) => {
  const fixture = await createFixture(context);
  const screenplay = [
    '第10集 雾港',
    '第8场 仓库',
    '林舟推门而入。',
    '第3集 回潮',
    '第2场 码头',
    '潮水漫过台阶。'
  ].join('\r\n');

  const created = await fixture.supervisor.createProject({
    displayName: '雾港追踪',
    screenplay: { filename: '雾港.txt', buffer: Buffer.from(screenplay, 'utf8') }
  });
  const restarted = createScreenplayPipelineSupervisor({ workspace: fixture.workspace });
  const status = await restarted.getStatus({ projectId: created.projectId });

  assert.equal(status.layoutVersion, 4);
  assert.equal(status.phase, 'ready');
  assert.deepEqual(status.episodes.map((episode) => ({
    episodeIndex: episode.episodeIndex,
    originalLabel: episode.originalLabel,
    sourceSpan: episode.sourceSpan,
    scenes: episode.scenes.map((scene) => ({
      sceneIndex: scene.sceneIndex,
      originalLabel: scene.originalLabel,
      sourceSpan: scene.sourceSpan
    }))
  })), [
    {
      episodeIndex: 1,
      originalLabel: '第10集 雾港',
      sourceSpan: { startByte: 0, endByte: 53 },
      scenes: [{
        sceneIndex: 1,
        originalLabel: '第8场 仓库',
        sourceSpan: { startByte: 16, endByte: 53 }
      }]
    },
    {
      episodeIndex: 2,
      originalLabel: '第3集 回潮',
      sourceSpan: { startByte: 53, endByte: 104 },
      scenes: [{
        sceneIndex: 2,
        originalLabel: '第2场 码头',
        sourceSpan: { startByte: 68, endByte: 104 }
      }]
    }
  ]);
  assert.match(status.sourceFingerprint, /^[a-f0-9]{64}$/u);
  assert.equal(status.sourceFrozenAt, null);

  const project = await fixture.workspace.getProject(created.projectId);
  const storage = currentScreenplayStoragePaths(projectOwnerPath(project.projectRoot, 'screenplay'));
  const manifest = JSON.parse(await readFile(storage.manifest, 'utf8'));
  const progress = JSON.parse(await readFile(storage.readingProgress, 'utf8'));
  const expectedSourceManifest = [{
    name: '雾港.txt',
    size: Buffer.byteLength(screenplay),
    sha256: createHash('sha256').update(Buffer.from(screenplay)).digest('hex')
  }];
  assert.deepEqual(manifest, {
    protocolVersion: 1,
    layoutVersion: 4,
    owner: 'screenplay-pipeline',
    sourceManifest: expectedSourceManifest,
    createdAt: '2026-08-30T01:02:03.000Z',
    updatedAt: '2026-08-30T01:02:03.000Z'
  });
  assert.equal(progress.protocolVersion, 1);
  assert.equal(progress.owner, 'screenplay-pipeline');
  assert.deepEqual(progress.sourceManifest, expectedSourceManifest);
});

test('normalized screenplay body accepts the exact 5 MiB boundary and rejects one byte more atomically', async (context) => {
  const fixture = await createFixture(context);

  const below = await fixture.supervisor.createProject({
    displayName: '正文低于边界',
    screenplay: {
      filename: 'below.txt',
      buffer: Buffer.from(screenplayWithNormalizedByteLength(MAX_NORMALIZED_SCREENPLAY_BYTES - 1))
    }
  });
  const exact = await fixture.supervisor.createProject({
    displayName: '正文恰好边界',
    screenplay: {
      filename: 'exact.txt',
      buffer: Buffer.from(screenplayWithNormalizedByteLength(MAX_NORMALIZED_SCREENPLAY_BYTES))
    }
  });

  assert.equal((await fixture.supervisor.getStatus({ projectId: below.projectId })).normalizedByteLength,
    MAX_NORMALIZED_SCREENPLAY_BYTES - 1);
  assert.equal((await fixture.supervisor.getStatus({ projectId: exact.projectId })).normalizedByteLength,
    MAX_NORMALIZED_SCREENPLAY_BYTES);
  await assert.rejects(
    fixture.supervisor.createProject({
      displayName: '正文超过边界',
      screenplay: {
        filename: 'above.txt',
        buffer: Buffer.from(screenplayWithNormalizedByteLength(MAX_NORMALIZED_SCREENPLAY_BYTES + 1))
      }
    }),
    { code: 'SCREENPLAY_BODY_TOO_LARGE' }
  );
  assert.deepEqual((await fixture.workspace.listProjects()).map(({ displayName }) => displayName).sort(), [
    '正文低于边界',
    '正文恰好边界'
  ]);
});

test('multiple text sources use deterministic natural filename order for one normalized body and fingerprint', async (context) => {
  const fixture = await createFixture(context);
  const part2 = '第一集 Cafe\u0301\r\n第1场 客厅\r\n门铃响起。';
  const part10 = '\uFEFF第二集 归航\r第2场 码头\r船只靠岸。';
  const inputs = [
    { filename: 'part10.txt', buffer: Buffer.from(part10) },
    { filename: 'part2.md', buffer: Buffer.from(part2) }
  ];

  const first = await fixture.supervisor.createProject({
    displayName: '多文件顺序一',
    screenplays: inputs
  });
  const second = await fixture.supervisor.createProject({
    displayName: '多文件顺序二',
    screenplays: [...inputs].reverse()
  });
  const firstStatus = await fixture.supervisor.getStatus({ projectId: first.projectId });
  const secondStatus = await fixture.supervisor.getStatus({ projectId: second.projectId });
  const expectedText = '第一集 Caf\u00e9\n第1场 客厅\n门铃响起。\n第二集 归航\n第2场 码头\n船只靠岸。';

  assert.equal(firstStatus.normalizedText, expectedText);
  assert.equal(firstStatus.normalizedByteLength, Buffer.byteLength(expectedText));
  assert.deepEqual(firstStatus.sourceManifest.map(({ name }) => name), ['part2.md', 'part10.txt']);
  assert.equal(secondStatus.normalizedText, expectedText);
  assert.equal(secondStatus.sourceFingerprint, firstStatus.sourceFingerprint);
  assert.deepEqual(secondStatus.sourceManifest, firstStatus.sourceManifest);
});

test('DOCX body text and mixed sources share normalization, ordering, and aggregate size semantics', async (context) => {
  const extractionCalls = [];
  const fixture = await createFixture(context, {
    extractDocxText: async ({ filename, buffer }) => {
      extractionCalls.push({ filename, bytes: buffer.toString('utf8') });
      return '第一集 DOCX\r\n第1场 表格\r\nCafe\u0301';
    }
  });

  const docxOnly = await fixture.supervisor.createProject({
    displayName: 'Word 正文',
    screenplay: { filename: 'script.docx', buffer: Buffer.from('docx-container') }
  });
  const mixed = await fixture.supervisor.createProject({
    displayName: '混合正文',
    screenplays: [
      { filename: 'part10.txt', buffer: Buffer.from('第二集 文本\r第2场 码头\r靠岸。') },
      { filename: 'part2.docx', buffer: Buffer.from('mixed-docx-container') }
    ]
  });
  const docxStatus = await fixture.supervisor.getStatus({ projectId: docxOnly.projectId });
  const mixedStatus = await fixture.supervisor.getStatus({ projectId: mixed.projectId });
  const frozenMixed = await fixture.supervisor.start({ projectId: mixed.projectId });

  assert.equal(docxStatus.normalizedText, '第一集 DOCX\n第1场 表格\nCaf\u00e9');
  assert.equal(
    mixedStatus.normalizedText,
    '第一集 DOCX\n第1场 表格\nCaf\u00e9\n第二集 文本\n第2场 码头\n靠岸。'
  );
  assert.deepEqual(mixedStatus.sourceManifest.map(({ name }) => name), ['part2.docx', 'part10.txt']);
  assert.equal(frozenMixed.phase, 'frozen');
  assert.equal(frozenMixed.normalizedText, mixedStatus.normalizedText);
  assert.equal(frozenMixed.sourceFingerprint, mixedStatus.sourceFingerprint);
  assert.deepEqual(extractionCalls, [
    { filename: 'script.docx', bytes: 'docx-container' },
    { filename: 'part2.docx', bytes: 'mixed-docx-container' },
    { filename: 'part2.docx', bytes: 'mixed-docx-container' }
  ]);
});

test('default DOCX boundary reads main-document paragraphs and tables but excludes headers', async (context) => {
  const fixture = await createFixture(context);
  const docxPath = join(fixture.root, 'real-screenplay.docx');
  await runPython([
    '-c',
    [
      'from docx import Document',
      'import sys',
      'document = Document()',
      "document.sections[0].header.paragraphs[0].text = '页眉不应进入正文'",
      "document.add_paragraph('第一集 真实DOCX')",
      "document.add_paragraph('第1场 客厅')",
      'table = document.add_table(rows=1, cols=1)',
      "table.cell(0, 0).text = '表格正文'",
      'document.save(sys.argv[1])'
    ].join(';'),
    docxPath
  ]);

  const created = await fixture.supervisor.createProject({
    displayName: '真实 Word 正文',
    screenplay: { filename: 'real.docx', buffer: await readFile(docxPath) }
  });
  const status = await fixture.supervisor.getStatus({ projectId: created.projectId });

  assert.equal(status.normalizedText, '第一集 真实DOCX\n第1场 客厅\n表格正文');
  assert.doesNotMatch(status.normalizedText, /页眉/u);
});

test('default DOCX boundary maps a valid oversized extracted body to the unified limit error', async (context) => {
  const fixture = await createFixture(context);
  const docxPath = join(fixture.root, 'oversized-screenplay.docx');
  await writeStoredDocxBody(docxPath, MAX_NORMALIZED_SCREENPLAY_BYTES + 1);

  await assert.rejects(
    fixture.supervisor.createProject({
      displayName: '真实 Word 正文超限',
      screenplay: { filename: 'oversized.docx', buffer: await readFile(docxPath) }
    }),
    { code: 'SCREENPLAY_BODY_TOO_LARGE' }
  );
  assert.deepEqual(await fixture.workspace.listProjects(), []);
});

test('default DOCX boundary removes a leading BOM before accepting exactly 5 MiB', async (context) => {
  const fixture = await createFixture(context);
  const docxPath = join(fixture.root, 'exact-bom-screenplay.docx');
  await writeStoredDocxBody(docxPath, MAX_NORMALIZED_SCREENPLAY_BYTES, { leadingBom: true });

  const created = await fixture.supervisor.createProject({
    displayName: '真实 Word 去 BOM 后恰好边界',
    screenplay: { filename: 'exact-bom.docx', buffer: await readFile(docxPath) }
  });
  const status = await fixture.supervisor.getStatus({ projectId: created.projectId });

  assert.equal(status.normalizedByteLength, MAX_NORMALIZED_SCREENPLAY_BYTES);
  assert.equal(status.normalizedText.startsWith('\uFEFF'), false);
});

test('mixed-source 5 MiB gate counts combined body bytes but excludes DOCX container overhead', async (context) => {
  const twoMiBBody = screenplayWithNormalizedByteLength(2 * 1024 * 1024);
  const exactRemainder = screenplayWithNormalizedByteLength(
    MAX_NORMALIZED_SCREENPLAY_BYTES - Buffer.byteLength(twoMiBBody) - 1
  );
  const fixture = await createFixture(context, {
    extractDocxText: async ({ filename }) => filename === 'overhead.docx'
      ? '第一集 正文\n第1场 客厅\n正文很短。'
      : exactRemainder
  });

  const overhead = await fixture.supervisor.createProject({
    displayName: '容器开销不计正文',
    screenplay: {
      filename: 'overhead.docx',
      buffer: Buffer.alloc(MAX_NORMALIZED_SCREENPLAY_BYTES + 128)
    }
  });
  const exact = await fixture.supervisor.createProject({
    displayName: '混合正文恰好边界',
    screenplays: [
      { filename: 'part1.txt', buffer: Buffer.from(twoMiBBody) },
      { filename: 'part2.docx', buffer: Buffer.from('small-container') }
    ]
  });

  assert.equal((await fixture.supervisor.getStatus({ projectId: overhead.projectId })).normalizedByteLength,
    Buffer.byteLength('第一集 正文\n第1场 客厅\n正文很短。'));
  assert.equal((await fixture.supervisor.getStatus({ projectId: exact.projectId })).normalizedByteLength,
    MAX_NORMALIZED_SCREENPLAY_BYTES);
  await assert.rejects(
    fixture.supervisor.createProject({
      displayName: '混合正文超过边界',
      screenplays: [
        { filename: 'part1.txt', buffer: Buffer.from(`${twoMiBBody}x`) },
        { filename: 'part2.docx', buffer: Buffer.from('small-container') }
      ]
    }),
    { code: 'SCREENPLAY_BODY_TOO_LARGE' }
  );
  assert.deepEqual((await fixture.workspace.listProjects()).map(({ displayName }) => displayName).sort(), [
    '容器开销不计正文',
    '混合正文恰好边界'
  ]);
  assert.deepEqual(
    (await readdir(join(fixture.softwareRoot, 'workspace', 'projects')))
      .filter((name) => name.startsWith('.creating-')),
    []
  );
});

test('DOCX boundary preserves the unified body-limit error and publishes no project', async (context) => {
  const fixture = await createFixture(context, {
    extractDocxText: async () => {
      const error = new Error('extracted DOCX body exceeds 5 MiB');
      error.code = 'SCREENPLAY_BODY_TOO_LARGE';
      throw error;
    }
  });

  await assert.rejects(
    fixture.supervisor.createProject({
      displayName: 'Word 正文超过边界',
      screenplay: { filename: 'oversized.docx', buffer: Buffer.from('valid-docx-container') }
    }),
    { code: 'SCREENPLAY_BODY_TOO_LARGE' }
  );
  assert.deepEqual(await fixture.workspace.listProjects(), []);
  assert.deepEqual(
    (await readdir(join(fixture.softwareRoot, 'workspace', 'projects')))
      .filter((name) => name.startsWith('.creating-')),
    []
  );
});

test('Markdown keeps duplicate, skipped, and out-of-order labels while assigning document-order indexes', async (context) => {
  const fixture = await createFixture(context);
  const screenplay = [
    '# 第七集 风暴',
    '## 第3场 灯塔',
    '风暴逼近。',
    '## 第3场 机房',
    '警报响起。',
    '# 第二集 晴空',
    '## 场景9 天台',
    '云层散开。'
  ].join('\n');

  const created = await fixture.supervisor.createProject({
    displayName: '乱序标签',
    screenplay: { filename: 'story.MD', buffer: Buffer.from(screenplay, 'utf8') }
  });
  const status = await fixture.supervisor.getStatus({ projectId: created.projectId });

  assert.deepEqual(status.episodes.map((episode) => ({
    episodeIndex: episode.episodeIndex,
    originalLabel: episode.originalLabel,
    scenes: episode.scenes.map((scene) => ({
      sceneIndex: scene.sceneIndex,
      originalLabel: scene.originalLabel,
      episodeIndex: scene.episodeIndex
    }))
  })), [
    {
      episodeIndex: 1,
      originalLabel: '# 第七集 风暴',
      scenes: [
        { sceneIndex: 1, originalLabel: '## 第3场 灯塔', episodeIndex: 1 },
        { sceneIndex: 2, originalLabel: '## 第3场 机房', episodeIndex: 1 }
      ]
    },
    {
      episodeIndex: 2,
      originalLabel: '# 第二集 晴空',
      scenes: [{ sceneIndex: 3, originalLabel: '## 场景9 天台', episodeIndex: 2 }]
    }
  ]);
});

test('unrecognized episode or scene boundaries fail before any project is published', async (context) => {
  for (const [displayName, screenplay] of [
    ['没有边界', '这是一段没有结构标记的剧本文本。'],
    ['只有集', '第一集 起点\n没有任何场景边界。'],
    ['只有场', '第1场 客厅\n没有任何剧集边界。']
  ]) {
    const fixture = await createFixture(context);
    await assert.rejects(
      fixture.supervisor.createProject({
        displayName,
        screenplay: { filename: `${displayName}.txt`, buffer: Buffer.from(screenplay, 'utf8') }
      }),
      { code: 'SCREENPLAY_BOUNDARIES_UNRECOGNIZED' }
    );
    assert.deepEqual(await fixture.workspace.listProjects(), []);
  }
});

test('run start freezes the complete raw source fingerprint and changed bytes require a new project', async (context) => {
  const fixture = await createFixture(context);
  const original = '第一集 起点\r\n第1场 客厅\r\n门铃响起。';
  const created = await fixture.supervisor.createProject({
    displayName: '冻结来源',
    screenplay: { filename: 'source.txt', buffer: Buffer.from(original, 'utf8') }
  });
  const ready = await fixture.supervisor.getStatus({ projectId: created.projectId });

  const frozen = await fixture.supervisor.start({ projectId: created.projectId });

  assert.equal(frozen.phase, 'frozen');
  assert.equal(frozen.sourceFingerprint, ready.sourceFingerprint);
  assert.equal(frozen.sourceFrozenAt, '2026-08-30T01:02:03.000Z');
  const restartedStatus = await createScreenplayPipelineSupervisor({ workspace: fixture.workspace }).getStatus({
    projectId: created.projectId
  });
  assert.equal(restartedStatus.schedulerActive, false);
  const { schedulerActive: _schedulerActive, ...restartedFrozen } = restartedStatus;
  assert.deepEqual(restartedFrozen, frozen);

  await assert.rejects(
    fixture.workspace.importScreenplay(created.projectId, {
      filename: 'source.txt',
      buffer: Buffer.from(`${original}\n换稿追加。`, 'utf8'),
      overwrite: true
    }),
    (error) => error?.code === 'SCREENPLAY_SOURCE_CHANGED'
      && /新建项目/u.test(error.message)
  );
  const unchangedStatus = await fixture.supervisor.getStatus({ projectId: created.projectId });
  assert.equal(unchangedStatus.schedulerActive, false);
  const { schedulerActive: _unchangedSchedulerActive, ...unchangedFrozen } = unchangedStatus;
  assert.deepEqual(unchangedFrozen, frozen);
  assert.deepEqual(await fixture.supervisor.start({ projectId: created.projectId }), frozen);

  const project = await fixture.workspace.getProject(created.projectId);
  await writeFile(join(project.screenplayRoot, 'source.txt'), original.replaceAll('\r\n', '\n'), 'utf8');
  await assert.rejects(
    fixture.supervisor.start({ projectId: created.projectId }),
    { code: 'SCREENPLAY_SOURCE_CHANGED' }
  );
  await writeFile(join(project.screenplayRoot, 'source.txt'), '彻底换稿且不再包含任何边界。', 'utf8');
  await assert.rejects(
    fixture.supervisor.start({ projectId: created.projectId }),
    { code: 'SCREENPLAY_SOURCE_CHANGED' }
  );
  const changedSourceStatus = await fixture.supervisor.getStatus({ projectId: created.projectId });
  assert.equal(changedSourceStatus.schedulerActive, false);
  const { schedulerActive: _changedSourceSchedulerActive, ...changedSourceFrozen } = changedSourceStatus;
  assert.deepEqual(changedSourceFrozen, frozen);
});

test('layout 1.2 project returns LEGACY_PROJECT_UNSUPPORTED without scanning or mutating its directory', async (context) => {
  const fixture = await createFixture(context);
  const projectId = 'legacy-1-2';
  const projectRoot = join(fixture.softwareRoot, 'workspace', 'projects', projectId);
  await mkdir(join(projectRoot, 'cache', 'screenplay', 'private'), { recursive: true });
  await mkdir(join(projectRoot, '剧本'), { recursive: true });
  await writeFile(join(projectRoot, 'cache', 'screenplay', 'private', 'sentinel.json'), '{"keep":true}\n');
  await writeFile(join(projectRoot, '剧本', 'legacy.txt'), '旧项目私有剧本，不应扫描。\n');
  const before = await treeContents(projectRoot);

  await assert.rejects(
    fixture.supervisor.getStatus({ projectId }),
    { code: 'LEGACY_PROJECT_UNSUPPORTED' }
  );
  await assert.rejects(
    fixture.supervisor.start({ projectId }),
    { code: 'LEGACY_PROJECT_UNSUPPORTED' }
  );
  await assert.rejects(
    fixture.supervisor.extractEpisode({ projectId, episodeIndex: 1, operationId: 'legacy-extract' }),
    { code: 'LEGACY_PROJECT_UNSUPPORTED' }
  );

  assert.deepEqual(await treeContents(projectRoot), before);
});

test('a published project with only one ownership document fails closed as invalid state', async (context) => {
  const fixture = await createFixture(context);
  const created = await fixture.supervisor.createProject({
    displayName: '清单缺失',
    screenplay: {
      filename: 'source.txt',
      buffer: Buffer.from('第一集 起点\n第1场 客厅\n门铃响起。')
    }
  });
  const project = await fixture.workspace.getProject(created.projectId);
  const storage = currentScreenplayStoragePaths(projectOwnerPath(project.projectRoot, 'screenplay'));
  await rm(storage.manifest);

  await assert.rejects(
    fixture.supervisor.getStatus({ projectId: created.projectId }),
    { code: 'SCREENPLAY_STATE_INVALID' }
  );
});

test('pause drains started category turns while closing episode retry and merge admissions', async (context) => {
  let releaseTurns;
  let propsStarted;
  const turnGate = new Promise((resolve) => { releaseTurns = resolve; });
  const propsEntered = new Promise((resolve) => { propsStarted = resolve; });
  const calls = [];
  let mergeCalls = 0;
  const fixture = await createFixture(context, {
    runCategoryTurn: async (invocation) => {
      calls.push({ category: invocation.category, attempt: invocation.attempt });
      if (invocation.category === 'props') propsStarted();
      await turnGate;
      return {
        output: invocation.category === 'props'
          ? {
              episodeIndex: invocation.episodeIndex,
              category: invocation.category,
              sourceFingerprint: invocation.sourceFingerprint,
              candidatez: []
            }
          : {
              episodeIndex: invocation.episodeIndex,
              category: invocation.category,
              sourceFingerprint: invocation.sourceFingerprint,
              candidates: []
            },
        toolCalls: []
      };
    },
    runMergeTurn: async () => {
      mergeCalls += 1;
      return { operations: [] };
    }
  });
  const created = await fixture.supervisor.createProject({
    displayName: '暂停排空活动调用',
    screenplay: {
      filename: 'pause.txt',
      buffer: Buffer.from(screenplayEpisodes(2))
    }
  });
  const started = await fixture.supervisor.start({ projectId: created.projectId });
  const extraction = fixture.supervisor.extractEpisode({
    projectId: created.projectId,
    episodeIndex: 1,
    operationId: 'pause-active-episode'
  });
  await propsEntered;

  const pausing = await fixture.supervisor.pause({
    projectId: created.projectId,
    operationId: 'pause-operation-1'
  });
  assert.equal(pausing.run.lifecycle, 'pausing');
  assert.equal(pausing.run.activeCalls.length, 1);

  releaseTurns();
  const drainedEpisode = await extraction;
  assert.equal(drainedEpisode.status, 'running');
  assert.equal(
    drainedEpisode.categories.find(({ category }) => category === 'props').attempts.length,
    1
  );
  assert.equal(calls.filter(({ category }) => category === 'props').length, 1);

  const paused = await fixture.supervisor.getStatus({ projectId: created.projectId });
  assert.equal(paused.run.lifecycle, 'paused');
  assert.deepEqual(paused.run.activeCalls, []);
  await assert.rejects(fixture.supervisor.extractEpisode({
    projectId: created.projectId,
    episodeIndex: 2,
    operationId: 'pause-must-not-admit-episode'
  }), { code: 'SCREENPLAY_RUN_PAUSED' });
  await assert.rejects(fixture.supervisor.mergeFirstBlock({
    projectId: created.projectId,
    operationId: 'pause-must-not-admit-merge',
    expectedPredecessor: null,
    expectedRunFence: started.mergeBlocks[0].runFence
  }), { code: 'SCREENPLAY_RUN_PAUSED' });
  assert.equal(calls.some(({ attempt }) => attempt > 1), false);
  assert.equal(mergeCalls, 0);
});

test('pause keeps world and production-note work admitted until their exact fence drains', async (context) => {
  const fixture = await createFixture(context);
  const created = await fixture.supervisor.createProject({
    displayName: '暂停排空交付 Agent',
    screenplay: { filename: 'delivery-pause.txt', buffer: Buffer.from(screenplayEpisodes(1)) }
  });
  await fixture.supervisor.start({ projectId: created.projectId });
  let releaseWorld;
  let worldStarted;
  const worldGate = new Promise((resolve) => { releaseWorld = resolve; });
  const worldEntered = new Promise((resolve) => { worldStarted = resolve; });
  const running = fixture.supervisor.runAdmittedWork({
    projectId: created.projectId,
    kind: 'world',
    key: 'world-overview',
    operationId: 'world-admission-1'
  }, async ({ authorizeNewWork, authorizeCompletion }) => {
    await authorizeNewWork();
    worldStarted();
    await worldGate;
    await authorizeCompletion();
    return 'completed';
  });
  await worldEntered;

  const pausing = await fixture.supervisor.pause({
    projectId: created.projectId,
    operationId: 'pause-world-admission'
  });
  assert.equal(pausing.run.lifecycle, 'pausing');
  assert.deepEqual(pausing.run.activeCalls.map(({ kind, key }) => ({ kind, key })), [
    { kind: 'world', key: 'world-overview' }
  ]);
  await assert.rejects(fixture.supervisor.continue({
    projectId: created.projectId,
    operationId: 'continue-before-world-drain'
  }), { code: 'SCREENPLAY_RUN_NOT_PAUSED' });

  releaseWorld();
  assert.equal(await running, 'completed');
  assert.equal((await fixture.supervisor.getStatus({ projectId: created.projectId })).run.lifecycle, 'paused');
});

test('cancel cannot pass an admitted call and then race a persistent commit', async (context) => {
  const fixture = await createFixture(context);
  const created = await fixture.supervisor.createProject({
    displayName: '取消与提交线性化',
    screenplay: { filename: 'commit-fence.txt', buffer: Buffer.from(screenplayEpisodes(1)) }
  });
  await fixture.supervisor.start({ projectId: created.projectId });
  let releaseCommitAttempt;
  let workReady;
  const commitGate = new Promise((resolve) => { releaseCommitAttempt = resolve; });
  const ready = new Promise((resolve) => { workReady = resolve; });
  let writes = 0;
  const running = fixture.supervisor.runAdmittedWork({
    projectId: created.projectId,
    kind: 'world',
    key: 'world-overview',
    operationId: 'commit-fence-world'
  }, async ({ authorizeCompletion, commit }) => {
    await authorizeCompletion();
    workReady();
    await commitGate;
    return commit(async () => {
      writes += 1;
      return 'published';
    });
  });
  await ready;

  const cancelled = await fixture.supervisor.cancel({
    projectId: created.projectId,
    operationId: 'cancel-before-commit'
  });
  releaseCommitAttempt();

  assert.equal(cancelled.run.lifecycle, 'cancelled');
  await assert.rejects(running, { code: 'SCREENPLAY_RUN_FENCE_RETIRED' });
  assert.equal(writes, 0);
});

test('Excel publishes its workbook and completes the run in one admission fence', async (context) => {
  const fixture = await createFixture(context);
  const created = await fixture.supervisor.createProject({
    displayName: 'Excel 发布完成线性化',
    screenplay: { filename: 'excel-completion-fence.txt', buffer: Buffer.from(screenplayEpisodes(1)) }
  });
  await fixture.supervisor.start({ projectId: created.projectId });
  let releaseWorkbookCommit;
  let reportWorkbookCommitEntered;
  let reportWorldEntered;
  const workbookCommitGate = new Promise((resolve) => { releaseWorkbookCommit = resolve; });
  const workbookCommitEntered = new Promise((resolve) => { reportWorkbookCommitEntered = resolve; });
  const worldEntered = new Promise((resolve) => { reportWorldEntered = resolve; });
  context.after(() => releaseWorkbookCommit());
  let workbookPublished = false;
  const completion = {
    assetCount: 1,
    formalAssetsSha256: 'a'.repeat(64),
    worldOverviewSha256: 'b'.repeat(64),
    workbookSha256: 'c'.repeat(64)
  };

  const excel = fixture.supervisor.runAdmittedWork({
    projectId: created.projectId,
    kind: 'excel',
    key: 'excel',
    operationId: 'excel-linearized-work'
  }, async ({ complete }) => complete({
    operationId: 'excel-linearized-completion',
    completion,
    commitOperation: async () => {
      reportWorkbookCommitEntered();
      await workbookCommitGate;
      workbookPublished = true;
    }
  }));
  const commitWasEntered = await Promise.race([
    workbookCommitEntered.then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), 250))
  ]);
  assert.equal(commitWasEntered, true);

  const world = fixture.supervisor.runAdmittedWork({
    projectId: created.projectId,
    kind: 'world',
    key: 'world-overview',
    operationId: 'world-must-not-pass-excel-completion'
  }, async () => { reportWorldEntered(); });
  const worldOutcome = world.then(
    () => ({ code: null }),
    (error) => ({ code: error?.code })
  );
  const worldPassedCompletionFence = await Promise.race([
    worldEntered.then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), 100))
  ]);
  assert.equal(worldPassedCompletionFence, false);

  releaseWorkbookCommit();
  await excel;
  assert.deepEqual(await worldOutcome, { code: 'SCREENPLAY_RUN_COMPLETED' });
  assert.equal(workbookPublished, true);
  const status = await fixture.supervisor.getStatus({ projectId: created.projectId });
  assert.equal(status.run.lifecycle, 'completed');
  assert.deepEqual(status.run.completion, completion);
  assert.deepEqual(status.run.activeCalls, []);
});

test('Excel completion replay recovers a post-commit response loss without publishing twice', async (context) => {
  const fixture = await createFixture(context);
  const created = await fixture.supervisor.createProject({
    displayName: 'Excel 发布后响应丢失恢复',
    screenplay: { filename: 'excel-post-commit-loss.txt', buffer: Buffer.from(screenplayEpisodes(1)) }
  });
  await fixture.supervisor.start({ projectId: created.projectId });
  const completion = {
    assetCount: 1,
    formalAssetsSha256: 'a'.repeat(64),
    worldOverviewSha256: 'b'.repeat(64),
    workbookSha256: 'c'.repeat(64)
  };
  let workbookPublications = 0;

  await assert.rejects(fixture.supervisor.runAdmittedWork({
    projectId: created.projectId,
    kind: 'excel',
    key: 'excel',
    operationId: 'excel-post-commit-work'
  }, async ({ complete }) => complete({
    operationId: 'excel-post-commit-completion',
    completion,
    commitOperation: async () => {
      workbookPublications += 1;
      throw Object.assign(new Error('workbook commit response was lost'), {
        code: 'WORKBOOK_COMMIT_RESPONSE_LOST'
      });
    }
  })), { code: 'WORKBOOK_COMMIT_RESPONSE_LOST' });

  const recovered = await fixture.supervisor.reconcileExcelCompletion({
    projectId: created.projectId,
    reconcileCompletion: async (candidate) => {
      assert.deepEqual(candidate, completion);
      return 'committed';
    }
  });

  assert.equal(workbookPublications, 1);
  assert.equal(recovered.outcome, 'committed');
  assert.equal(recovered.run.lifecycle, 'completed');
  assert.deepEqual(recovered.run.completion, completion);
  const status = await fixture.supervisor.getStatus({ projectId: created.projectId });
  assert.equal(status.run.lifecycle, 'completed');
  assert.deepEqual(status.run.completion, completion);
  assert.deepEqual(status.run.activeCalls, []);
});

test('completed Excel repair replay settles a published workbook without rebuilding it', async (context) => {
  const fixture = await createFixture(context);
  const created = await fixture.supervisor.createProject({
    displayName: 'Excel 终态修复响应丢失',
    screenplay: { filename: 'excel-repair-response-loss.txt', buffer: Buffer.from(screenplayEpisodes(1)) }
  });
  await fixture.supervisor.start({ projectId: created.projectId });
  const original = {
    assetCount: 1,
    formalAssetsSha256: 'a'.repeat(64),
    worldOverviewSha256: 'b'.repeat(64),
    workbookSha256: 'c'.repeat(64)
  };
  const repaired = { ...original, workbookSha256: 'd'.repeat(64) };
  await fixture.supervisor.runAdmittedWork({
    projectId: created.projectId,
    kind: 'excel',
    key: 'excel',
    operationId: 'excel-before-terminal-repair'
  }, async ({ complete }) => complete({
    operationId: 'excel-before-terminal-repair:complete',
    completion: original,
    commitOperation: async () => {}
  }));
  let workbookPublications = 0;

  await assert.rejects(fixture.supervisor.repairExcelCompletion({
    projectId: created.projectId,
    operationId: 'excel-terminal-repair',
    expectedCompletion: original,
    completion: repaired,
    commitOperation: async () => {
      workbookPublications += 1;
      throw Object.assign(new Error('repaired workbook commit response was lost'), {
        code: 'WORKBOOK_COMMIT_RESPONSE_LOST'
      });
    }
  }), { code: 'WORKBOOK_COMMIT_RESPONSE_LOST' });
  assert.deepEqual((await fixture.supervisor.getStatus({
    projectId: created.projectId
  })).run.completion, original);

  const recovered = await fixture.supervisor.reconcileExcelRepair({
    projectId: created.projectId,
    reconcileCompletion: async (candidate) => {
      assert.deepEqual(candidate, repaired);
      return 'committed';
    }
  });
  assert.equal(recovered.outcome, 'committed');
  assert.deepEqual(recovered.run.completion, repaired);
  assert.equal(workbookPublications, 1);
  assert.equal((await fixture.supervisor.reconcileExcelRepair({
    projectId: created.projectId,
    reconcileCompletion: async () => {
      throw new Error('settled repair must not reconcile or publish again');
    }
  })).outcome, 'none');
  assert.equal(workbookPublications, 1);
});

test('project deletion settles a published completed-workbook repair before quiescence', async (context) => {
  const original = {
    assetCount: 1,
    formalAssetsSha256: 'a'.repeat(64),
    worldOverviewSha256: 'b'.repeat(64),
    workbookSha256: 'c'.repeat(64)
  };
  const repaired = { ...original, workbookSha256: 'd'.repeat(64) };
  let reconciliations = 0;
  const fixture = await createFixture(context, {
    reconcileExcelCompletion: async ({ completion }) => {
      reconciliations += 1;
      assert.deepEqual(completion, repaired);
      return 'committed';
    }
  });
  const created = await fixture.supervisor.createProject({
    displayName: '删除前核销 Excel 终态修复',
    screenplay: { filename: 'delete-terminal-repair.txt', buffer: Buffer.from(screenplayEpisodes(1)) }
  });
  await fixture.supervisor.start({ projectId: created.projectId });
  await fixture.supervisor.runAdmittedWork({
    projectId: created.projectId,
    kind: 'excel',
    key: 'excel',
    operationId: 'excel-before-delete-repair'
  }, async ({ complete }) => complete({
    operationId: 'excel-before-delete-repair:complete',
    completion: original,
    commitOperation: async () => {}
  }));
  await assert.rejects(fixture.supervisor.repairExcelCompletion({
    projectId: created.projectId,
    operationId: 'excel-repair-before-delete',
    expectedCompletion: original,
    completion: repaired,
    commitOperation: async () => {
      throw Object.assign(new Error('published repair response lost'), {
        code: 'WORKBOOK_COMMIT_RESPONSE_LOST'
      });
    }
  }), { code: 'WORKBOOK_COMMIT_RESPONSE_LOST' });

  await fixture.supervisor.coordinateProjectDeletion({
    projectId: created.projectId,
    operationId: 'delete-after-terminal-repair'
  });

  assert.equal(reconciliations, 1);
  assert.deepEqual((await fixture.supervisor.getStatus({
    projectId: created.projectId
  })).run.completion, repaired);
});

test('an aborted Excel completion intent is cleared before a fresh admission publishes', async (context) => {
  const fixture = await createFixture(context);
  const created = await fixture.supervisor.createProject({
    displayName: 'Excel 未发布事务重试',
    screenplay: { filename: 'excel-aborted-intent.txt', buffer: Buffer.from(screenplayEpisodes(1)) }
  });
  await fixture.supervisor.start({ projectId: created.projectId });
  const completion = {
    assetCount: 1,
    formalAssetsSha256: 'a'.repeat(64),
    worldOverviewSha256: 'b'.repeat(64),
    workbookSha256: 'c'.repeat(64)
  };

  await assert.rejects(fixture.supervisor.runAdmittedWork({
    projectId: created.projectId,
    kind: 'excel',
    key: 'excel',
    operationId: 'excel-aborted-work'
  }, async ({ complete }) => complete({
    operationId: 'excel-aborted-completion',
    completion,
    commitOperation: async () => {
      throw Object.assign(new Error('workbook was not published'), {
        code: 'WORKBOOK_PRECOMMIT_FAILED'
      });
    }
  })), { code: 'WORKBOOK_PRECOMMIT_FAILED' });

  const reconciled = await fixture.supervisor.reconcileExcelCompletion({
    projectId: created.projectId,
    reconcileCompletion: async () => 'aborted'
  });
  assert.equal(reconciled.outcome, 'aborted');
  assert.equal(reconciled.run.lifecycle, 'running');

  let publications = 0;
  await fixture.supervisor.runAdmittedWork({
    projectId: created.projectId,
    kind: 'excel',
    key: 'excel',
    operationId: 'excel-fresh-work'
  }, async ({ complete }) => complete({
    operationId: 'excel-fresh-completion',
    completion,
    commitOperation: async () => { publications += 1; }
  }));

  assert.equal(publications, 1);
  assert.equal((await fixture.supervisor.getStatus({
    projectId: created.projectId
  })).run.lifecycle, 'completed');
});

test('project deletion reconciles a committed Excel intent before quiescing the completed run', async (context) => {
  const completion = {
    assetCount: 1,
    formalAssetsSha256: 'a'.repeat(64),
    worldOverviewSha256: 'b'.repeat(64),
    workbookSha256: 'c'.repeat(64)
  };
  let reconciliations = 0;
  let interruptions = 0;
  const fixture = await createFixture(context, {
    reconcileExcelCompletion: async ({ completion: expected }) => {
      reconciliations += 1;
      assert.deepEqual(expected, completion);
      return 'committed';
    },
    interruptProjectTurns: async () => {
      interruptions += 1;
      return [];
    }
  });
  const created = await fixture.supervisor.createProject({
    displayName: '删除前恢复已发布 Excel',
    screenplay: { filename: 'delete-committed-excel.txt', buffer: Buffer.from(screenplayEpisodes(1)) }
  });
  await fixture.supervisor.start({ projectId: created.projectId });
  const project = await fixture.workspace.getProject(created.projectId);
  await assert.rejects(fixture.supervisor.runAdmittedWork({
    projectId: created.projectId,
    kind: 'excel',
    key: 'excel',
    operationId: 'delete-committed-excel-work'
  }, async ({ complete }) => complete({
    operationId: 'delete-committed-excel-completion',
    completion,
    commitOperation: async () => {
      throw Object.assign(new Error('published response lost'), {
        code: 'WORKBOOK_COMMIT_RESPONSE_LOST'
      });
    }
  })), { code: 'WORKBOOK_COMMIT_RESPONSE_LOST' });

  await fixture.supervisor.coordinateProjectDeletion({
    projectId: created.projectId,
    operationId: 'delete-after-committed-excel'
  });

  assert.equal(reconciliations, 1);
  assert.equal(interruptions, 0);
  assert.equal((await fixture.supervisor.getStatus({
    projectId: created.projectId
  })).run.lifecycle, 'completed');
  await fixture.workspace.deleteProject(created.projectId);
  assert.equal(await lstat(project.projectRoot).then(() => true, () => false), false);
});

test('project deletion clears an aborted Excel intent before cancelling and quiescing', async (context) => {
  const completion = {
    assetCount: 1,
    formalAssetsSha256: 'a'.repeat(64),
    worldOverviewSha256: 'b'.repeat(64),
    workbookSha256: 'c'.repeat(64)
  };
  const fixture = await createFixture(context, {
    reconcileExcelCompletion: async () => 'aborted'
  });
  const created = await fixture.supervisor.createProject({
    displayName: '删除前回滚未发布 Excel',
    screenplay: { filename: 'delete-aborted-excel.txt', buffer: Buffer.from(screenplayEpisodes(1)) }
  });
  await fixture.supervisor.start({ projectId: created.projectId });
  const project = await fixture.workspace.getProject(created.projectId);
  await assert.rejects(fixture.supervisor.runAdmittedWork({
    projectId: created.projectId,
    kind: 'excel',
    key: 'excel',
    operationId: 'delete-aborted-excel-work'
  }, async ({ complete }) => complete({
    operationId: 'delete-aborted-excel-completion',
    completion,
    commitOperation: async () => {
      throw Object.assign(new Error('precommit failed'), { code: 'WORKBOOK_PRECOMMIT_FAILED' });
    }
  })), { code: 'WORKBOOK_PRECOMMIT_FAILED' });

  await fixture.supervisor.coordinateProjectDeletion({
    projectId: created.projectId,
    operationId: 'delete-after-aborted-excel'
  });

  assert.equal((await fixture.supervisor.getStatus({
    projectId: created.projectId
  })).run.lifecycle, 'cancelled');
  await fixture.workspace.deleteProject(created.projectId);
  assert.equal(await lstat(project.projectRoot).then(() => true, () => false), false);
});

test('project deletion fails closed when Excel completion evidence is unknown or unreadable', async (context) => {
  for (const [suffix, reconcileExcelCompletion, expectedCode] of [
    ['missing', null, 'SCREENPLAY_RUN_COMPLETION_RECOVERY_REQUIRED'],
    ['unknown', async () => 'unknown', 'SCREENPLAY_RUN_COMPLETION_RECOVERY_INVALID'],
    ['error', async () => {
      throw Object.assign(new Error('workbook evidence unreadable'), {
        code: 'WORKBOOK_COMPLETION_EVIDENCE_UNREADABLE'
      });
    }, 'WORKBOOK_COMPLETION_EVIDENCE_UNREADABLE']
  ]) {
    await context.test(suffix, async (subcontext) => {
      const fixture = await createFixture(subcontext, { reconcileExcelCompletion });
      const created = await fixture.supervisor.createProject({
        displayName: `删除前证据${suffix}`,
        screenplay: { filename: `delete-${suffix}-excel.txt`, buffer: Buffer.from(screenplayEpisodes(1)) }
      });
      await fixture.supervisor.start({ projectId: created.projectId });
      const project = await fixture.workspace.getProject(created.projectId);
      const completion = {
        assetCount: 1,
        formalAssetsSha256: 'a'.repeat(64),
        worldOverviewSha256: 'b'.repeat(64),
        workbookSha256: 'c'.repeat(64)
      };
      await assert.rejects(fixture.supervisor.runAdmittedWork({
        projectId: created.projectId,
        kind: 'excel',
        key: 'excel',
        operationId: `delete-${suffix}-excel-work`
      }, async ({ complete }) => complete({
        operationId: `delete-${suffix}-excel-completion`,
        completion,
        commitOperation: async () => {
          throw Object.assign(new Error('completion response lost'), {
            code: 'WORKBOOK_COMMIT_RESPONSE_LOST'
          });
        }
      })), { code: 'WORKBOOK_COMMIT_RESPONSE_LOST' });

      await assert.rejects(fixture.supervisor.coordinateProjectDeletion({
        projectId: created.projectId,
        operationId: `delete-${suffix}-must-fail-closed`
      }), { code: expectedCode });
      assert.equal(await lstat(project.projectRoot).then(() => true, () => false), true);
      assert.equal((await fixture.supervisor.getStatus({
        projectId: created.projectId
      })).run.lifecycle, 'running');
    });
  }
});

test('project deletion waits for interrupted direct world work before removing its workspace', async (context) => {
  let releaseWorld;
  let reportWorldStarted;
  const worldGate = new Promise((resolve) => { releaseWorld = resolve; });
  const worldStarted = new Promise((resolve) => { reportWorldStarted = resolve; });
  const fixture = await createFixture(context, {
    interruptProjectTurns: async ({ retiredCalls }) => {
      releaseWorld();
      return retiredCalls.map(() => ({
        status: 'interrupt_requested_before_identity', threadId: null, turnId: null
      }));
    }
  });
  const created = await fixture.supervisor.createProject({
    displayName: '删除等待世界观调用',
    screenplay: { filename: 'delete-world.txt', buffer: Buffer.from(screenplayEpisodes(1)) }
  });
  await fixture.supervisor.start({ projectId: created.projectId });
  const project = await fixture.workspace.getProject(created.projectId);
  let workSettled = false;
  const running = fixture.supervisor.runAdmittedWork({
    projectId: created.projectId,
    kind: 'world',
    key: 'world-overview',
    operationId: 'delete-blocked-world'
  }, async () => {
    reportWorldStarted();
    await worldGate;
  }).finally(() => { workSettled = true; });
  const runningOutcome = running.then(
    () => ({ code: null }),
    (error) => ({ code: error?.code })
  );
  await worldStarted;

  const deletionSupervisor = createScreenplayPipelineSupervisor({
    workspace: fixture.workspace,
    interruptProjectTurns: async ({ retiredCalls }) => {
      releaseWorld();
      return retiredCalls.map(() => ({
        status: 'interrupt_requested_before_identity', threadId: null, turnId: null
      }));
    }
  });
  await deletionSupervisor.coordinateProjectDeletion({
    projectId: created.projectId,
    operationId: 'delete-running-world'
  });

  assert.equal(workSettled, true);
  assert.deepEqual(await runningOutcome, { code: 'SCREENPLAY_RUN_FENCE_RETIRED' });
  await fixture.workspace.deleteProject(created.projectId);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(await lstat(project.projectRoot).then(() => true, (error) => {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }), false);
});

test('deleting one scheduled project quiesces only that project while another keeps running', async (context) => {
  let releaseDeletedProject;
  let releaseContinuingProject;
  let reportDeletedProjectStarted;
  let reportContinuingProjectStarted;
  const deletedGate = new Promise((resolve) => { releaseDeletedProject = resolve; });
  const continuingGate = new Promise((resolve) => { releaseContinuingProject = resolve; });
  context.after(() => {
    releaseDeletedProject();
    releaseContinuingProject();
  });
  const deletedStarted = new Promise((resolve) => { reportDeletedProjectStarted = resolve; });
  const continuingStarted = new Promise((resolve) => { reportContinuingProjectStarted = resolve; });
  const projectByFingerprint = new Map();
  let deletedProjectId = null;
  const fixture = await createFixture(context, {
    interruptProjectTurns: async ({ retiredCalls }) => {
      releaseDeletedProject();
      return retiredCalls.map(() => ({
        status: 'interrupt_requested_before_identity', threadId: null, turnId: null
      }));
    },
    runCategoryTurn: async (invocation) => {
      const projectId = projectByFingerprint.get(invocation.sourceFingerprint);
      if (projectId === deletedProjectId) {
        reportDeletedProjectStarted();
        await deletedGate;
      } else {
        reportContinuingProjectStarted();
        await continuingGate;
      }
      return {
        output: {
          episodeIndex: invocation.episodeIndex,
          category: invocation.category,
          sourceFingerprint: invocation.sourceFingerprint,
          candidates: []
        },
        toolCalls: []
      };
    },
    runMergeTurn: async () => ({ operations: [] })
  });
  const deletedProject = await fixture.supervisor.createProject({
    displayName: '删除活动调度项目',
    screenplay: { filename: 'deleted.txt', buffer: Buffer.from(screenplayEpisodes(1)) }
  });
  deletedProjectId = deletedProject.projectId;
  const deletedStatus = await fixture.supervisor.start({ projectId: deletedProject.projectId });
  projectByFingerprint.set(deletedStatus.sourceFingerprint, deletedProject.projectId);
  const continuingProject = await fixture.supervisor.createProject({
    displayName: '删除时继续调度项目',
    screenplay: { filename: 'continuing.txt', buffer: Buffer.from(screenplayEpisodes(1)) }
  });
  const continuingStatus = await fixture.supervisor.start({ projectId: continuingProject.projectId });
  projectByFingerprint.set(continuingStatus.sourceFingerprint, continuingProject.projectId);
  const deletedProjectRoot = (await fixture.workspace.getProject(deletedProject.projectId)).projectRoot;

  const scheduling = fixture.supervisor.runScheduler({ operationId: 'delete-one-active-scheduler' });
  await Promise.all([deletedStarted, continuingStarted]);
  await fixture.supervisor.coordinateProjectDeletion({
    projectId: deletedProject.projectId,
    operationId: 'delete-active-scheduler-project'
  });
  assert.equal((await fixture.supervisor.getSchedulerStatus()).projects.some(({ projectId }) => (
    projectId === deletedProject.projectId
  )), false);
  await fixture.workspace.deleteProject(deletedProject.projectId);
  releaseContinuingProject();
  await scheduling;
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(await lstat(deletedProjectRoot).then(() => true, (error) => {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }), false);
});

test('cancel fences a merge turn result before its persistent journal can advance', async (context) => {
  let releaseTurn;
  let turnStarted;
  const gate = new Promise((resolve) => { releaseTurn = resolve; });
  const entered = new Promise((resolve) => { turnStarted = resolve; });
  const setup = await createReadyMergeFixture(context, async (invocation) => {
    turnStarted();
    await gate;
    return { operations: validMergeOperations(invocation) };
  });
  const merging = setup.merge();
  await entered;
  assert.equal((await setup.fixture.supervisor.getStatus({
    projectId: setup.created.projectId
  })).mergeBlocks[0].mergeExecution.stage, 'turn_started');

  await setup.fixture.supervisor.cancel({
    projectId: setup.created.projectId,
    operationId: 'cancel-before-merge-turn-journal'
  });
  releaseTurn();

  await assert.rejects(merging, { code: 'SCREENPLAY_RUN_FENCE_RETIRED' });
  const after = await setup.fixture.supervisor.getStatus({ projectId: setup.created.projectId });
  assert.equal(after.mergeBlocks[0].mergeExecution.stage, 'turn_started');
  assert.equal(after.mergeBlocks[0].partitionRevision, null);
});

test('cancel replay retains exact admitted turn identities for restart interruption', async (context) => {
  const interruptionRequests = [];
  const fixture = await createFixture(context, {
    interruptProjectTurns: async (request) => {
      interruptionRequests.push(structuredClone(request));
      return [{
        status: 'terminal_reconciled',
        threadId: 'thread-persisted',
        turnId: 'turn-persisted',
        turnStatus: 'interrupted'
      }];
    }
  });
  const created = await fixture.supervisor.createProject({
    displayName: '取消重放保留精确 turn',
    screenplay: { filename: 'cancel-replay.txt', buffer: Buffer.from(screenplayEpisodes(1)) }
  });
  await fixture.supervisor.start({ projectId: created.projectId });
  let releaseWork;
  let identityRecorded;
  const gate = new Promise((resolve) => { releaseWork = resolve; });
  const recorded = new Promise((resolve) => { identityRecorded = resolve; });
  const running = fixture.supervisor.runAdmittedWork({
    projectId: created.projectId,
    kind: 'world',
    key: 'world-overview',
    operationId: 'persisted-world-turn'
  }, async ({ recordInvocationIdentity }) => {
    await recordInvocationIdentity({ threadId: 'thread-persisted', turnId: 'turn-persisted' });
    identityRecorded();
    await gate;
  });
  await recorded;

  const first = await fixture.supervisor.cancel({
    projectId: created.projectId,
    operationId: 'cancel-with-persisted-turn'
  });
  const replay = await fixture.supervisor.cancel({
    projectId: created.projectId,
    operationId: 'cancel-with-persisted-turn'
  });

  assert.deepEqual(first.run, replay.run);
  assert.equal(interruptionRequests.length, 1);
  for (const request of interruptionRequests) {
    assert.deepEqual(request.retiredCalls[0].turns, [{
      threadId: 'thread-persisted', turnId: 'turn-persisted'
    }]);
  }
  releaseWork();
  await assert.rejects(running, { code: 'SCREENPLAY_RUN_FENCE_RETIRED' });
});

test('cancel interruption ledger preserves final evidence and the original operation revision', async (context) => {
  let releaseWork;
  let identityRecorded;
  const gate = new Promise((resolve) => { releaseWork = resolve; });
  const recorded = new Promise((resolve) => { identityRecorded = resolve; });
  const fixture = await createFixture(context);
  const created = await fixture.supervisor.createProject({
    displayName: '取消证据单调账本',
    screenplay: { filename: 'cancel-ledger.txt', buffer: Buffer.from(screenplayEpisodes(1)) }
  });
  await fixture.supervisor.start({ projectId: created.projectId });
  const running = fixture.supervisor.runAdmittedWork({
    projectId: created.projectId,
    kind: 'world',
    key: 'world-overview',
    operationId: 'cancel-ledger-world'
  }, async ({ recordInvocationIdentity }) => {
    await recordInvocationIdentity({ threadId: 'thread-ledger', turnId: 'turn-ledger' });
    identityRecorded();
    await gate;
  });
  const runningOutcome = running.then(
    () => ({ code: null }),
    (error) => ({ code: error?.code })
  );
  context.after(async () => {
    releaseWork();
    await runningOutcome;
  });
  await recorded;
  const project = await fixture.workspace.getProject(created.projectId);
  const persisted = await readScreenplayPipelineState(project.projectRoot, created.projectId);
  const blocks = await readMergeBlocks(project.projectRoot, persisted.document);
  const cancellation = await requestScreenplayCancel(
    project.projectRoot,
    persisted.document,
    blocks,
    'cancel-ledger-operation',
    { releaseRetiredLeases: false }
  );
  const observedOperationRevision = cancellation.run.revision;
  const finalEvidence = [{
    status: 'interrupt_requested_before_identity', threadId: null, turnId: null
  }, {
    status: 'terminal_reconciled',
    threadId: 'thread-ledger',
    turnId: 'turn-ledger',
    turnStatus: 'interrupted'
  }];

  const finalized = await recordScreenplayCancelInterruptions(
    project.projectRoot,
    persisted.document,
    blocks,
    {
      operationId: 'cancel-ledger-operation',
      observedOperationRevision,
      interruptions: finalEvidence
    }
  );
  const merged = await recordScreenplayCancelInterruptions(
    project.projectRoot,
    persisted.document,
    blocks,
    {
      operationId: 'cancel-ledger-operation',
      observedOperationRevision,
      interruptions: [{
        status: 'outcome_unknown', threadId: 'thread-ledger', turnId: 'turn-ledger'
      }, {
        status: 'interrupt_requested', threadId: 'thread-new', turnId: 'turn-new'
      }]
    }
  );

  assert.equal(finalized.run.revision, observedOperationRevision);
  assert.equal(merged.run.revision, observedOperationRevision);
  assert.deepEqual(merged.interruptions, [...finalEvidence, {
    status: 'interrupt_requested', threadId: 'thread-new', turnId: 'turn-new'
  }]);
  const storage = currentScreenplayStoragePaths(projectOwnerPath(project.projectRoot, 'screenplay'));
  const durableState = JSON.parse(await readFile(storage.screenplayRunState, 'utf8'));
  const cancelOperation = durableState.operations.find(({ operationId }) => (
    operationId === 'cancel-ledger-operation'
  ));
  assert.equal(cancelOperation.revision, observedOperationRevision);
  assert.deepEqual(cancelOperation.result.interruptions, merged.interruptions);
  await assert.rejects(recordScreenplayCancelInterruptions(
    project.projectRoot,
    persisted.document,
    blocks,
    {
      operationId: 'cancel-ledger-operation',
      observedOperationRevision: observedOperationRevision + 1,
      interruptions: merged.interruptions
    }
  ), { code: 'SCREENPLAY_RUN_OPERATION_CONFLICT' });

  releaseWork();
  assert.deepEqual(await runningOutcome, { code: 'SCREENPLAY_RUN_FENCE_RETIRED' });
});

test('concurrent cancel callers cannot downgrade terminal interruption evidence', async (context) => {
  let releaseWork;
  let identityRecorded;
  let releaseTerminal;
  let releaseStaleUnknown;
  let firstInterruptionStarted;
  let secondInterruptionStarted;
  const workGate = new Promise((resolve) => { releaseWork = resolve; });
  const recorded = new Promise((resolve) => { identityRecorded = resolve; });
  const terminalGate = new Promise((resolve) => { releaseTerminal = resolve; });
  const staleUnknownGate = new Promise((resolve) => { releaseStaleUnknown = resolve; });
  const firstStarted = new Promise((resolve) => { firstInterruptionStarted = resolve; });
  const secondStarted = new Promise((resolve) => { secondInterruptionStarted = resolve; });
  context.after(async () => {
    releaseWork();
    releaseTerminal();
    releaseStaleUnknown();
    await runningOutcome;
  });
  let interruptionCallCount = 0;
  const fixture = await createFixture(context, {
    interruptProjectTurns: async () => {
      const callIndex = interruptionCallCount;
      interruptionCallCount += 1;
      if (callIndex === 0) {
        firstInterruptionStarted();
        await terminalGate;
        return [{
          status: 'terminal_reconciled',
          threadId: 'thread-concurrent-cancel',
          turnId: 'turn-concurrent-cancel',
          turnStatus: 'interrupted'
        }];
      }
      secondInterruptionStarted();
      await staleUnknownGate;
      return [{
        status: 'outcome_unknown',
        threadId: 'thread-concurrent-cancel',
        turnId: 'turn-concurrent-cancel'
      }];
    }
  });
  const created = await fixture.supervisor.createProject({
    displayName: '并发取消证据单调',
    screenplay: {
      filename: 'concurrent-cancel-ledger.txt', buffer: Buffer.from(screenplayEpisodes(1))
    }
  });
  await fixture.supervisor.start({ projectId: created.projectId });
  const running = fixture.supervisor.runAdmittedWork({
    projectId: created.projectId,
    kind: 'world',
    key: 'world-overview',
    operationId: 'concurrent-cancel-world'
  }, async ({ recordInvocationIdentity }) => {
    await recordInvocationIdentity({
      threadId: 'thread-concurrent-cancel', turnId: 'turn-concurrent-cancel'
    });
    identityRecorded();
    await workGate;
  });
  const runningOutcome = running.then(
    () => ({ code: null }),
    (error) => ({ code: error?.code })
  );
  await recorded;

  const firstCancel = fixture.supervisor.cancel({
    projectId: created.projectId,
    operationId: 'concurrent-cancel-operation'
  });
  await firstStarted;
  const staleCancel = fixture.supervisor.cancel({
    projectId: created.projectId,
    operationId: 'concurrent-cancel-operation'
  });
  await secondStarted;
  const project = await fixture.workspace.getProject(created.projectId);
  const storage = currentScreenplayStoragePaths(projectOwnerPath(project.projectRoot, 'screenplay'));
  const createdState = JSON.parse(await readFile(storage.screenplayRunState, 'utf8'));
  const observedOperationRevision = createdState.operations.find(({ operationId }) => (
    operationId === 'concurrent-cancel-operation'
  )).revision;
  releaseTerminal();
  const firstResult = await firstCancel;
  releaseStaleUnknown();
  const staleResult = await staleCancel;

  assert.deepEqual(firstResult.interruptions, [{
    status: 'terminal_reconciled',
    threadId: 'thread-concurrent-cancel',
    turnId: 'turn-concurrent-cancel',
    turnStatus: 'interrupted'
  }]);
  assert.deepEqual(staleResult.interruptions, firstResult.interruptions);
  const finalState = JSON.parse(await readFile(storage.screenplayRunState, 'utf8'));
  const cancelOperation = finalState.operations.find(({ operationId }) => (
    operationId === 'concurrent-cancel-operation'
  ));
  assert.equal(cancelOperation.revision, observedOperationRevision);
  assert.deepEqual(cancelOperation.result.interruptions, firstResult.interruptions);

  releaseWork();
  assert.deepEqual(await runningOutcome, { code: 'SCREENPLAY_RUN_FENCE_RETIRED' });
});

test('tokenless cancel replay never deletes an ABA replacement admission lock', async (context) => {
  const fixture = await createFixture(context);
  const created = await fixture.supervisor.createProject({
    displayName: '取消重放锁替换保护',
    screenplay: { filename: 'cancel-lock-replay.txt', buffer: Buffer.from(screenplayEpisodes(1)) }
  });
  await fixture.supervisor.start({ projectId: created.projectId });
  let releaseWork;
  let workEntered;
  const gate = new Promise((resolve) => { releaseWork = resolve; });
  const entered = new Promise((resolve) => { workEntered = resolve; });
  const running = fixture.supervisor.runAdmittedWork({
    projectId: created.projectId,
    kind: 'world',
    key: 'world-overview',
    operationId: 'cancel-lock-original-work'
  }, async () => {
    workEntered();
    await gate;
  });
  await entered;
  const project = await fixture.workspace.getProject(created.projectId);
  const storage = currentScreenplayStoragePaths(projectOwnerPath(project.projectRoot, 'screenplay'));
  const beforeCancel = JSON.parse(await readFile(storage.screenplayRunState, 'utf8'));
  const admitted = beforeCancel.activeCalls[0];
  await fixture.supervisor.cancel({
    projectId: created.projectId,
    operationId: 'cancel-lock-replay'
  });
  const lockPath = join(storage.screenplayRunCallLocks, `${admitted.admissionId}.json`);
  releaseWork();
  await running.catch(() => undefined);
  const replacement = await acquirePipelineLock(lockPath, {
    kind: 'screenplay_world_admission',
    key: admitted.key,
    operationId: admitted.operationId,
    executionId: admitted.runFence.executionId,
    fenceEpoch: admitted.runFence.fenceEpoch,
    runId: admitted.runFence.runId,
    leaseMode: 'transient'
  }, { checkTransaction: false, recoverStale: false });

  await fixture.supervisor.cancel({
    projectId: created.projectId,
    operationId: 'cancel-lock-replay'
  });
  assert.equal((await readPipelineLock(lockPath)).token, replacement.token);
  await releasePipelineLock(lockPath, { token: replacement.token });
});

test('legacy active run calls and operation snapshots gain empty turn journals on read', async (context) => {
  const fixture = await createFixture(context);
  const created = await fixture.supervisor.createProject({
    displayName: '旧活动 run 迁移',
    screenplay: { filename: 'legacy-active-run.txt', buffer: Buffer.from(screenplayEpisodes(1)) }
  });
  await fixture.supervisor.start({ projectId: created.projectId });
  let releaseWork;
  let workEntered;
  const gate = new Promise((resolve) => { releaseWork = resolve; });
  const entered = new Promise((resolve) => { workEntered = resolve; });
  const running = fixture.supervisor.runAdmittedWork({
    projectId: created.projectId,
    kind: 'world',
    key: 'world-overview',
    operationId: 'legacy-active-world'
  }, async () => {
    workEntered();
    await gate;
  });
  await entered;
  await fixture.supervisor.pause({
    projectId: created.projectId,
    operationId: 'legacy-active-pause'
  });

  const project = await fixture.workspace.getProject(created.projectId);
  const storage = currentScreenplayStoragePaths(projectOwnerPath(project.projectRoot, 'screenplay'));
  const state = JSON.parse(await readFile(storage.screenplayRunState, 'utf8'));
  delete state.completion;
  delete state.completionIntent;
  for (const call of state.activeCalls) delete call.turns;
  for (const operation of state.operations) {
    for (const call of operation.result.activeCalls) delete call.turns;
  }
  await writeFile(storage.screenplayRunState, `${JSON.stringify(state, null, 2)}\n`, 'utf8');

  const migrated = await fixture.supervisor.getStatus({ projectId: created.projectId });
  assert.equal(migrated.run.lifecycle, 'pausing');
  assert.deepEqual(migrated.run.activeCalls[0].turns, []);
  releaseWork();
  await running;
  assert.equal((await fixture.supervisor.getStatus({
    projectId: created.projectId
  })).run.lifecycle, 'paused');
});

test('legacy cancel_requested authority migrates to replayable cancelled state for deletion', async (context) => {
  const fixture = await createFixture(context);
  const created = await fixture.supervisor.createProject({
    displayName: '旧取消 run 迁移',
    screenplay: { filename: 'legacy-cancelled-run.txt', buffer: Buffer.from(screenplayEpisodes(1)) }
  });
  await fixture.supervisor.start({ projectId: created.projectId });
  await fixture.supervisor.pause({
    projectId: created.projectId,
    operationId: 'legacy-cancel-pause'
  });
  await fixture.supervisor.cancel({
    projectId: created.projectId,
    operationId: 'legacy-cancel-operation'
  });

  const project = await fixture.workspace.getProject(created.projectId);
  const storage = currentScreenplayStoragePaths(projectOwnerPath(project.projectRoot, 'screenplay'));
  const state = JSON.parse(await readFile(storage.screenplayRunState, 'utf8'));
  delete state.completion;
  delete state.completionIntent;
  state.lifecycle = 'cancel_requested';
  const cancelOperation = state.operations.find(({ action }) => action === 'cancel');
  cancelOperation.result = {
    lifecycle: 'cancel_requested',
    runFence: cancelOperation.result.runFence,
    activeCalls: cancelOperation.result.retiredCalls.map(({ turns: _turns, ...call }) => call)
  };
  for (const operation of state.operations) {
    for (const call of operation.result.activeCalls) delete call.turns;
  }
  await writeFile(storage.screenplayRunState, `${JSON.stringify(state, null, 2)}\n`, 'utf8');

  const migrated = await fixture.supervisor.getStatus({ projectId: created.projectId });
  assert.equal(migrated.run.lifecycle, 'cancelled');
  await fixture.supervisor.coordinateProjectDeletion({
    projectId: created.projectId,
    operationId: 'legacy-cancel-delete'
  });
});

test('tampered admission ids fail before cancellation can resolve a path outside the call-lock directory', async (context) => {
  const fixture = await createFixture(context);
  const created = await fixture.supervisor.createProject({
    displayName: '非法 admission 路径',
    screenplay: { filename: 'admission-path.txt', buffer: Buffer.from(screenplayEpisodes(1)) }
  });
  await fixture.supervisor.start({ projectId: created.projectId });
  let releaseWork;
  let workEntered;
  const gate = new Promise((resolve) => { releaseWork = resolve; });
  const entered = new Promise((resolve) => { workEntered = resolve; });
  const running = fixture.supervisor.runAdmittedWork({
    projectId: created.projectId,
    kind: 'world',
    key: 'world-overview',
    operationId: 'tampered-admission-work'
  }, async () => {
    workEntered();
    await gate;
  });
  await entered;
  const project = await fixture.workspace.getProject(created.projectId);
  const storage = currentScreenplayStoragePaths(projectOwnerPath(project.projectRoot, 'screenplay'));
  const state = JSON.parse(await readFile(storage.screenplayRunState, 'utf8'));
  state.activeCalls[0].admissionId = '../escape';
  await writeFile(storage.screenplayRunState, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  const sentinel = join(storage.screenplayRunCallLocks, '..', 'escape.json');
  await writeFile(sentinel, 'do-not-delete\n', 'utf8');

  await assert.rejects(fixture.supervisor.cancel({
    projectId: created.projectId,
    operationId: 'cancel-tampered-admission'
  }), { code: 'SCREENPLAY_RUN_STATE_INVALID' });
  assert.equal(await readFile(sentinel, 'utf8'), 'do-not-delete\n');
  releaseWork();
  await running.catch(() => undefined);
});

test('pausing gates write commands, permits cancel upgrade, and drains an active merge', async (context) => {
  let mergeStarted;
  let releaseMerge;
  const entered = new Promise((resolve) => { mergeStarted = resolve; });
  const gate = new Promise((resolve) => { releaseMerge = resolve; });
  const setup = await createReadyMergeFixture(context, async (invocation) => {
    mergeStarted();
    await gate;
    return { operations: validMergeOperations(invocation) };
  });
  const merging = setup.merge();
  await entered;
  assert.equal((await setup.fixture.supervisor.getStatus({
    projectId: setup.created.projectId
  })).mergeBlocks[0].mergeExecution.stage, 'turn_started');

  const pausing = await setup.fixture.supervisor.pause({
    projectId: setup.created.projectId,
    operationId: 'pause-active-merge'
  });
  assert.equal(pausing.run.lifecycle, 'pausing');
  assert.deepEqual(pausing.run.activeCalls.map(({ kind, key }) => ({ kind, key })), [
    { kind: 'merge', key: 'block-001' }
  ]);
  await assert.rejects(setup.fixture.supervisor.resolveEpisodeFailure({
    projectId: setup.created.projectId,
    episodeIndex: 1,
    operationId: 'write-during-pause',
    disposition: 'cancel'
  }), { code: 'SCREENPLAY_RUN_PAUSED' });
  await assert.rejects(setup.fixture.supervisor.continue({
    projectId: setup.created.projectId,
    operationId: 'continue-before-drain'
  }), { code: 'SCREENPLAY_RUN_NOT_PAUSED' });

  releaseMerge();
  const committed = await merging;
  assert.equal(committed.status, 'committed');
  assert.equal((await setup.fixture.supervisor.getStatus({
    projectId: setup.created.projectId
  })).run.lifecycle, 'paused');
  assert.deepEqual(await setup.fixture.supervisor.pause({
    projectId: setup.created.projectId,
    operationId: 'pause-active-merge'
  }), pausing);

  const cancelled = await setup.fixture.supervisor.cancel({
    projectId: setup.created.projectId,
    operationId: 'upgrade-paused-to-cancel'
  });
  assert.equal(cancelled.run.lifecycle, 'cancelled');
  assert.deepEqual(await setup.fixture.supervisor.cancel({
    projectId: setup.created.projectId,
    operationId: 'upgrade-paused-to-cancel'
  }), cancelled);
});

test('cancel directly retires the run fence, interrupts active calls, and rejects late completion', async (context) => {
  let categoryStarted;
  let releaseCategories;
  const entered = new Promise((resolve) => { categoryStarted = resolve; });
  const gate = new Promise((resolve) => { releaseCategories = resolve; });
  const interruptions = [];
  const fixture = await createFixture(context, {
    runCategoryTurn: async (invocation) => {
      if (invocation.category === 'characters') categoryStarted();
      await gate;
      return {
        output: {
          episodeIndex: invocation.episodeIndex,
          category: invocation.category,
          sourceFingerprint: invocation.sourceFingerprint,
          candidates: []
        },
        toolCalls: []
      };
    },
    interruptProjectTurns: async (request) => {
      interruptions.push(request);
      return request.retiredCalls.map(() => ({
        status: 'interrupt_requested_before_identity', threadId: null, turnId: null
      }));
    }
  });
  const created = await fixture.supervisor.createProject({
    displayName: '直接取消活动调用',
    screenplay: {
      filename: 'cancel.txt',
      buffer: Buffer.from(screenplayEpisodes(1))
    }
  });
  const started = await fixture.supervisor.start({ projectId: created.projectId });
  const extraction = fixture.supervisor.extractEpisode({
    projectId: created.projectId,
    episodeIndex: 1,
    operationId: 'cancel-active-episode'
  });
  const extractionOutcome = extraction.then(
    (value) => ({ value, error: null }),
    (error) => ({ value: null, error })
  );
  await entered;

  const cancelled = await fixture.supervisor.cancel({
    projectId: created.projectId,
    operationId: 'cancel-directly'
  });

  assert.equal(cancelled.run.lifecycle, 'cancelled');
  assert.deepEqual(cancelled.run.activeCalls, []);
  assert.equal(cancelled.run.runFence.fenceEpoch, started.run.runFence.fenceEpoch + 1);
  assert.notEqual(cancelled.run.runFence.executionId, started.run.runFence.executionId);
  assert.equal(interruptions.length, 1);
  assert.deepEqual(interruptions[0].retiredCalls.map(({ kind, key, operationId }) => ({
    kind, key, operationId
  })), [{ kind: 'episode', key: '1', operationId: 'cancel-active-episode' }]);

  releaseCategories();
  assert.equal((await extractionOutcome).error?.code, 'SCREENPLAY_RUN_FENCE_RETIRED');
  await assert.rejects(fixture.supervisor.extractEpisode({
    projectId: created.projectId,
    episodeIndex: 1,
    operationId: 'cancel-must-not-readmit'
  }), { code: 'SCREENPLAY_RUN_CANCELLED' });
});

test('cancel drains every category branch before settling the episode admission', async (context) => {
  let reportAllCategories;
  let releaseFirstCategory;
  let releasePeerCategories;
  const allCategoriesStarted = new Promise((resolve) => { reportAllCategories = resolve; });
  const firstCategoryGate = new Promise((resolve) => { releaseFirstCategory = resolve; });
  const peerCategoryGate = new Promise((resolve) => { releasePeerCategories = resolve; });
  const startedCategories = new Set();
  context.after(() => {
    releaseFirstCategory();
    releasePeerCategories();
  });
  const fixture = await createFixture(context, {
    runCategoryTurn: async (invocation) => {
      startedCategories.add(invocation.category);
      if (startedCategories.size === EPISODE_CANDIDATE_CATEGORIES.length) {
        reportAllCategories();
      }
      await firstCategoryGate;
      if (invocation.category !== EPISODE_CANDIDATE_CATEGORIES[0]) {
        await peerCategoryGate;
      }
      return {
        output: {
          episodeIndex: invocation.episodeIndex,
          category: invocation.category,
          sourceFingerprint: invocation.sourceFingerprint,
          candidates: []
        },
        toolCalls: []
      };
    },
    interruptProjectTurns: async (request) => request.retiredCalls.map(() => ({
      status: 'interrupt_requested_before_identity', threadId: null, turnId: null
    }))
  });
  const created = await fixture.supervisor.createProject({
    displayName: '取消排空类别分支',
    screenplay: {
      filename: 'cancel-drain.txt',
      buffer: Buffer.from(screenplayEpisodes(1))
    }
  });
  await fixture.supervisor.start({ projectId: created.projectId });
  const extraction = fixture.supervisor.extractEpisode({
    projectId: created.projectId,
    episodeIndex: 1,
    operationId: 'cancel-drain-episode'
  });
  const extractionOutcome = extraction.then(
    (value) => ({ value, error: null }),
    (error) => ({ value: null, error })
  );
  await allCategoriesStarted;
  await fixture.supervisor.cancel({
    projectId: created.projectId,
    operationId: 'cancel-drain-run'
  });

  releaseFirstCategory();
  const earlyOutcome = await Promise.race([
    extractionOutcome.then(() => 'settled'),
    new Promise((resolve) => setTimeout(() => resolve('draining'), 1000))
  ]);
  releasePeerCategories();
  await new Promise((resolve) => setImmediate(resolve));
  await fixture.supervisor.cancel({
    projectId: created.projectId,
    operationId: 'cancel-drain-run'
  });
  const settled = await extractionOutcome;

  assert.equal(earlyOutcome, 'draining');
  assert.equal(settled.error?.code, 'SCREENPLAY_RUN_FENCE_RETIRED');
  assert.equal(startedCategories.size, EPISODE_CANDIDATE_CATEGORIES.length);
});

test('continue preserves the run DAG and checkpoints while rotating execution and fence epoch', async (context) => {
  let categoryCalls = 0;
  let mergeCalls = 0;
  const fixture = await createFixture(context, {
    runCategoryTurn: async (invocation) => {
      categoryCalls += 1;
      return {
        output: {
          episodeIndex: invocation.episodeIndex,
          category: invocation.category,
          sourceFingerprint: invocation.sourceFingerprint,
          candidates: []
        },
        toolCalls: []
      };
    },
    runMergeTurn: async () => {
      mergeCalls += 1;
      return { operations: [] };
    }
  });
  const created = await fixture.supervisor.createProject({
    displayName: '继续同一持久 DAG',
    screenplay: {
      filename: 'continue.txt',
      buffer: Buffer.from(screenplayEpisodes(7))
    }
  });
  const started = await fixture.supervisor.start({ projectId: created.projectId });
  for (let episodeIndex = 1; episodeIndex <= 7; episodeIndex += 1) {
    await fixture.supervisor.extractEpisode({
      projectId: created.projectId,
      episodeIndex,
      operationId: `continue-extract-${episodeIndex}`
    });
  }
  const firstPartition = await fixture.supervisor.merge({
    projectId: created.projectId,
    blockId: 'block-001',
    operationId: 'continue-merge-001',
    expectedPredecessor: null,
    expectedRunFence: started.run.runFence
  });
  const beforePause = await fixture.supervisor.getStatus({ projectId: created.projectId });
  await fixture.supervisor.pause({
    projectId: created.projectId,
    operationId: 'continue-pause'
  });

  const continued = await fixture.supervisor.continue({
    projectId: created.projectId,
    operationId: 'continue-operation'
  });
  const continuedStatus = await fixture.supervisor.getStatus({ projectId: created.projectId });
  assert.equal(continued.run.runId, beforePause.run.runId);
  assert.equal(continued.run.sourceFingerprint, beforePause.run.sourceFingerprint);
  assert.equal(continued.run.planFingerprint, beforePause.run.planFingerprint);
  assert.equal(continued.run.lifecycle, 'running');
  assert.equal(continued.run.runFence.fenceEpoch, beforePause.run.runFence.fenceEpoch + 1);
  assert.notEqual(continued.run.runFence.executionId, beforePause.run.runFence.executionId);
  assert.deepEqual(continuedStatus.episodes, beforePause.episodes);
  assert.deepEqual(continuedStatus.episodeExtractions, beforePause.episodeExtractions);
  assert.equal(continuedStatus.mergeBlocks[0].partitionRevision, firstPartition.partitionRevision);
  assert.deepEqual(continuedStatus.mergeBlocks[0].predecessor, null);
  assert.deepEqual(continuedStatus.mergeBlocks[1].predecessor, {
    revisionId: firstPartition.partitionRevision,
    partitionHash: firstPartition.partitionHash
  });
  assert.deepEqual(continuedStatus.mergeBlocks[1].runFence, continued.run.runFence);
  assert.deepEqual(await fixture.supervisor.continue({
    projectId: created.projectId,
    operationId: 'continue-operation'
  }), continued);

  const callsBeforeReplay = categoryCalls;
  await fixture.supervisor.extractEpisode({
    projectId: created.projectId,
    episodeIndex: 7,
    operationId: 'continue-extract-7'
  });
  assert.equal(categoryCalls, callsBeforeReplay);
  const secondPartition = await fixture.supervisor.merge({
    projectId: created.projectId,
    blockId: 'block-002',
    operationId: 'continue-merge-002',
    expectedPredecessor: {
      revisionId: firstPartition.partitionRevision,
      partitionHash: firstPartition.partitionHash
    },
    expectedRunFence: continued.run.runFence
  });
  assert.deepEqual(secondPartition.runFence, continued.run.runFence);
  assert.equal(mergeCalls, 2);
});

test('restart recover rebuilds readiness only from the persisted DAG and never redoes checkpoints', async (context) => {
  let categoryCalls = 0;
  const fixture = await createFixture(context, {
    runCategoryTurn: async (invocation) => {
      categoryCalls += 1;
      return {
        output: {
          episodeIndex: invocation.episodeIndex,
          category: invocation.category,
          sourceFingerprint: invocation.sourceFingerprint,
          candidates: []
        },
        toolCalls: []
      };
    }
  });
  const created = await fixture.supervisor.createProject({
    displayName: '持久 DAG 恢复',
    screenplay: {
      filename: 'recover.txt',
      buffer: Buffer.from(screenplayEpisodes(7))
    }
  });
  await fixture.supervisor.start({ projectId: created.projectId });
  for (let episodeIndex = 1; episodeIndex <= 6; episodeIndex += 1) {
    await fixture.supervisor.extractEpisode({
      projectId: created.projectId,
      episodeIndex,
      operationId: `recover-extract-${episodeIndex}`
    });
  }
  const callsBeforeRestart = categoryCalls;
  const restarted = createScreenplayPipelineSupervisor({
    workspace: fixture.workspace,
    runCategoryTurn: async () => assert.fail('recover must not redo a successful checkpoint'),
    runMergeTurn: async () => assert.fail('recover readiness must not claim a merge')
  });

  const recovered = await restarted.recover({
    projectId: created.projectId,
    uiPhase: 'review'
  });
  assert.equal(categoryCalls, callsBeforeRestart);
  assert.deepEqual(recovered.dag, {
    readyEpisodeTickets: [7],
    recoverableEpisodeAttempts: [],
    readyMergeClaims: ['block-001'],
    recoverableMergeAttempts: [],
    waitingPredecessor: [],
    committedBlocks: []
  });
  assert.equal(recovered.status.phase, 'frozen');
  assert.equal(recovered.status.mergeBlocks[0].status, 'ready');
  assert.equal(recovered.status.mergeBlocks[1].status, 'collecting_members');
  assert.equal(recovered.status.episodeExtractions.length, 6);
});

for (const crashPhase of ['after_ready', 'after_claim', 'after_turn', 'after_reducer']) {
  test(`persistent merge DAG recovers the ${crashPhase} crash window exactly once`, async (context) => {
    let faultArmed = true;
    let mergeCalls = 0;
    const runMergeTurn = async (invocation) => {
      mergeCalls += 1;
      return { operations: validMergeOperations(invocation) };
    };
    const setup = await createReadyMergeFixture(context, runMergeTurn, {
      mergeMaybeFault: (phase) => {
        if (faultArmed && phase === crashPhase) {
          faultArmed = false;
          throw new Error(`injected merge DAG crash at ${phase}`);
        }
      }
    });

    await assert.rejects(setup.merge(), new RegExp(`injected merge DAG crash at ${crashPhase}`, 'u'));
    const restarted = createScreenplayPipelineSupervisor({
      workspace: setup.fixture.workspace,
      runMergeTurn
    });
    const recovered = await restarted.mergeFirstBlock({
      projectId: setup.created.projectId,
      operationId: 'merge-validation-operation',
      expectedPredecessor: null,
      expectedRunFence: setup.frozen.run.runFence
    });
    const replayed = await restarted.mergeFirstBlock({
      projectId: setup.created.projectId,
      operationId: 'merge-validation-operation',
      expectedPredecessor: null,
      expectedRunFence: setup.frozen.run.runFence
    });

    assert.equal(mergeCalls, 1);
    assert.equal(recovered.status, 'committed');
    assert.deepEqual(replayed, recovered);
    assert.equal((await restarted.recover({ projectId: setup.created.projectId }))
      .dag.committedBlocks.length, 1);
  });
}

test('a reduction persistence crash preserves the returned turn and never calls Agent again', async (context) => {
  let faultArmed = true;
  let mergeCalls = 0;
  const runMergeTurn = async (invocation) => {
    mergeCalls += 1;
    return { operations: validMergeOperations(invocation) };
  };
  const setup = await createReadyMergeFixture(context, runMergeTurn, {
    mergeMaybeFault: (phase) => {
      if (faultArmed && phase === 'before_reduction_persist') {
        faultArmed = false;
        throw new Error('injected reduction persistence crash');
      }
    }
  });

  await assert.rejects(setup.merge(), /injected reduction persistence crash/u);
  assert.equal((await setup.fixture.supervisor.getStatus({ projectId: setup.created.projectId }))
    .mergeBlocks[0].mergeExecution.stage, 'turn_returned');
  const restarted = createScreenplayPipelineSupervisor({
    workspace: setup.fixture.workspace,
    runMergeTurn: async () => assert.fail('persisted returned turn must not call Agent again')
  });
  const committed = await restarted.mergeFirstBlock({
    projectId: setup.created.projectId,
    operationId: 'merge-validation-operation',
    expectedPredecessor: null,
    expectedRunFence: setup.frozen.run.runFence
  });

  assert.equal(committed.status, 'committed');
  assert.equal(mergeCalls, 1);
});

test('Continue rebinds a proven-unsubmitted old-epoch claim without duplicating an Agent turn', async (context) => {
  let faultArmed = true;
  let mergeCalls = 0;
  const setup = await createReadyMergeFixture(context, async (invocation) => {
    mergeCalls += 1;
    return { operations: validMergeOperations(invocation) };
  }, {
    mergeMaybeFault: (phase) => {
      if (faultArmed && phase === 'after_claim') {
        faultArmed = false;
        throw new Error('injected old claimed epoch');
      }
    }
  });
  await assert.rejects(setup.merge(), /injected old claimed epoch/u);
  assert.equal(mergeCalls, 0);
  assert.equal((await setup.fixture.supervisor.getStatus({ projectId: setup.created.projectId }))
    .mergeBlocks[0].mergeExecution.stage, 'claimed');

  await setup.fixture.supervisor.pause({
    projectId: setup.created.projectId,
    operationId: 'pause-after-old-claim'
  });
  const continued = await setup.fixture.supervisor.continue({
    projectId: setup.created.projectId,
    operationId: 'continue-after-old-claim'
  });
  const committed = await setup.fixture.supervisor.mergeFirstBlock({
    projectId: setup.created.projectId,
    operationId: 'rebind-old-unsubmitted-claim',
    expectedPredecessor: null,
    expectedRunFence: continued.run.runFence
  });

  assert.equal(committed.status, 'committed');
  assert.deepEqual(committed.runFence, continued.run.runFence);
  assert.equal(mergeCalls, 1);
});

test('an invalid old-epoch turn receipt enters the persisted retry protocol after Continue', async (context) => {
  let faultArmed = true;
  let mergeCalls = 0;
  const setup = await createReadyMergeFixture(context, async (invocation) => {
    mergeCalls += 1;
    return {
      operations: mergeCalls === 1 ? [] : validMergeOperations(invocation)
    };
  }, {
    mergeMaybeFault: (phase) => {
      if (faultArmed && phase === 'after_turn') {
        faultArmed = false;
        throw new Error('injected invalid old turn receipt');
      }
    }
  });
  await assert.rejects(setup.merge(), /injected invalid old turn receipt/u);
  assert.equal((await setup.fixture.supervisor.getStatus({ projectId: setup.created.projectId }))
    .mergeBlocks[0].mergeExecution.stage, 'turn_returned');

  await setup.fixture.supervisor.pause({
    projectId: setup.created.projectId,
    operationId: 'pause-after-invalid-old-turn'
  });
  const continued = await setup.fixture.supervisor.continue({
    projectId: setup.created.projectId,
    operationId: 'continue-after-invalid-old-turn'
  });
  const committed = await setup.fixture.supervisor.mergeFirstBlock({
    projectId: setup.created.projectId,
    operationId: 'retry-invalid-old-turn',
    expectedPredecessor: null,
    expectedRunFence: continued.run.runFence
  });

  assert.equal(committed.status, 'committed');
  assert.equal(mergeCalls, 2);
  assert.equal((await setup.fixture.supervisor.getStatus({ projectId: setup.created.projectId }))
    .mergeBlocks[0].attempts, undefined);
});

test('a trusted old-epoch reducer receipt is adopted once by Continue without another Agent turn', async (context) => {
  let faultArmed = true;
  let mergeCalls = 0;
  const setup = await createReadyMergeFixture(context, async (invocation) => {
    mergeCalls += 1;
    return { operations: validMergeOperations(invocation) };
  }, {
    mergeMaybeFault: (phase) => {
      if (faultArmed && phase === 'after_reducer') {
        faultArmed = false;
        throw new Error('injected old epoch completion');
      }
    }
  });
  await assert.rejects(setup.merge(), /injected old epoch completion/u);
  const saved = await setup.fixture.supervisor.getStatus({ projectId: setup.created.projectId });
  assert.deepEqual(saved.mergeBlocks[0].mergeExecution, {
    operationId: 'merge-validation-operation',
    attempt: 1,
    stage: 'reduced',
    runFence: setup.frozen.run.runFence
  });
  const recoveredDag = await setup.fixture.supervisor.recover({
    projectId: setup.created.projectId
  });
  assert.deepEqual(recoveredDag.dag.readyMergeClaims, []);
  assert.deepEqual(recoveredDag.dag.recoverableMergeAttempts, [{
    blockId: 'block-001',
    operationId: 'merge-validation-operation',
    stage: 'reduced',
    runFence: setup.frozen.run.runFence
  }]);

  await setup.fixture.supervisor.pause({
    projectId: setup.created.projectId,
    operationId: 'pause-after-old-turn'
  });
  const continued = await setup.fixture.supervisor.continue({
    projectId: setup.created.projectId,
    operationId: 'continue-after-old-turn'
  });
  await assert.rejects(setup.fixture.supervisor.mergeFirstBlock({
    projectId: setup.created.projectId,
    operationId: 'merge-validation-operation',
    expectedPredecessor: null,
    expectedRunFence: setup.frozen.run.runFence
  }), { code: 'MERGE_RUN_FENCE_CONFLICT' });

  const isolated = await setup.fixture.supervisor.getStatus({ projectId: setup.created.projectId });
  assert.equal(mergeCalls, 1);
  assert.equal(isolated.mergeBlocks[0].partitionRevision, null);
  assert.deepEqual(isolated.mergeBlocks[0].mergeExecution.runFence, setup.frozen.run.runFence);
  assert.notDeepEqual(isolated.mergeBlocks[0].mergeExecution.runFence, continued.run.runFence);

  const committed = await setup.fixture.supervisor.mergeFirstBlock({
    projectId: setup.created.projectId,
    operationId: 'continued-merge-from-trusted-reduction',
    expectedPredecessor: null,
    expectedRunFence: continued.run.runFence
  });
  assert.equal(committed.status, 'committed');
  assert.deepEqual(committed.runFence, continued.run.runFence);
  assert.equal(mergeCalls, 1);
  assert.deepEqual(await setup.fixture.supervisor.mergeFirstBlock({
    projectId: setup.created.projectId,
    operationId: 'continued-merge-from-trusted-reduction',
    expectedPredecessor: null,
    expectedRunFence: continued.run.runFence
  }), committed);
});

test('cross-service pause and continue operations have one replayable authoritative result', async (context) => {
  const fixture = await createFixture(context);
  const created = await fixture.supervisor.createProject({
    displayName: '跨服务暂停继续',
    screenplay: {
      filename: 'concurrent-control.txt',
      buffer: Buffer.from(screenplayEpisodes(1))
    }
  });
  await fixture.supervisor.start({ projectId: created.projectId });
  const peer = createScreenplayPipelineSupervisor({
    workspace: createSoftwareWorkspace({
      softwareRoot: fixture.softwareRoot,
      engineRoot: fixture.engineRoot
    })
  });

  const pauseOutcomes = await Promise.allSettled([
    fixture.supervisor.pause({ projectId: created.projectId, operationId: 'pause-authority-a' }),
    peer.pause({ projectId: created.projectId, operationId: 'pause-authority-b' })
  ]);
  assert.equal(pauseOutcomes.filter(({ status }) => status === 'fulfilled').length, 1);
  assert.deepEqual(pauseOutcomes.filter(({ status }) => status === 'rejected')
    .map(({ reason }) => reason.code), ['SCREENPLAY_RUN_OPERATION_CONFLICT']);
  const pauseWinner = pauseOutcomes.find(({ status }) => status === 'fulfilled').value;
  const pauseOperationId = pauseOutcomes[0].status === 'fulfilled'
    ? 'pause-authority-a'
    : 'pause-authority-b';
  assert.deepEqual(await peer.pause({
    projectId: created.projectId,
    operationId: pauseOperationId
  }), pauseWinner);

  const continueOutcomes = await Promise.allSettled([
    fixture.supervisor.continue({
      projectId: created.projectId, operationId: 'continue-authority-a'
    }),
    peer.continue({ projectId: created.projectId, operationId: 'continue-authority-b' })
  ]);
  assert.equal(continueOutcomes.filter(({ status }) => status === 'fulfilled').length, 1);
  assert.deepEqual(continueOutcomes.filter(({ status }) => status === 'rejected')
    .map(({ reason }) => reason.code), ['SCREENPLAY_RUN_NOT_PAUSED']);
  const continueWinner = continueOutcomes.find(({ status }) => status === 'fulfilled').value;
  const continueOperationId = continueOutcomes[0].status === 'fulfilled'
    ? 'continue-authority-a'
    : 'continue-authority-b';
  assert.deepEqual(await peer.continue({
    projectId: created.projectId,
    operationId: continueOperationId
  }), continueWinner);

  await fixture.supervisor.pause({
    projectId: created.projectId,
    operationId: 'pause-after-authoritative-continue'
  });
  assert.deepEqual(await peer.pause({
    projectId: created.projectId,
    operationId: pauseOperationId
  }), pauseWinner);
  assert.deepEqual(await peer.continue({
    projectId: created.projectId,
    operationId: continueOperationId
  }), continueWinner);
  await assert.rejects(peer.continue({
    projectId: created.projectId,
    operationId: pauseOperationId
  }), { code: 'SCREENPLAY_RUN_OPERATION_CONFLICT' });
});

test('restart retires a dead admission and reconciles exact persisted turns after continue', async (context) => {
  const fixture = await createFixture(context);
  const created = await fixture.supervisor.createProject({
    displayName: '死亡进程恢复',
    screenplay: {
      filename: 'dead-process.txt',
      buffer: Buffer.from(screenplayEpisodes(1))
    }
  });
  const started = await fixture.supervisor.start({ projectId: created.projectId });
  const child = spawn(process.execPath, [
    join(process.cwd(), 'tests', 'fixtures', 'screenplay-episode-process.mjs'),
    fixture.softwareRoot,
    fixture.engineRoot,
    created.projectId,
    'dead-process-extraction'
  ], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true });
  context.after(() => {
    if (child.exitCode === null) child.kill();
  });
  await new Promise((resolve, reject) => {
    child.once('message', resolve);
    child.once('error', reject);
    child.once('exit', (code, signal) => reject(new Error(
      `episode child exited before attempts persisted: ${signal ?? code}`
    )));
  });
  const pausing = await fixture.supervisor.pause({
    projectId: created.projectId,
    operationId: 'pause-before-process-death'
  });
  assert.equal(pausing.run.lifecycle, 'pausing');
  const childExited = new Promise((resolve) => child.once('exit', resolve));
  child.send({ type: 'crash' });
  await childExited;

  let newTurnCalls = 0;
  const restarted = createScreenplayPipelineSupervisor({
    workspace: fixture.workspace,
    runCategoryTurn: async () => {
      newTurnCalls += 1;
      assert.fail('exact persisted turns must reconcile without a new turn');
    },
    reconcileCategoryTurn: async ({ episodeIndex, category, threadId, turnId,
      sourceFingerprint }) => ({
      status: 'succeeded',
      threadId,
      turnId,
      output: { episodeIndex, category, sourceFingerprint, candidates: [] },
      toolCalls: []
    })
  });
  const recovered = await restarted.recover({ projectId: created.projectId });
  assert.equal(recovered.status.run.lifecycle, 'paused');
  assert.deepEqual(recovered.status.run.activeCalls, []);
  assert.deepEqual(recovered.dag.recoverableEpisodeAttempts, [{
    episodeIndex: 1,
    operationId: 'dead-process-extraction'
  }]);
  const continued = await restarted.continue({
    projectId: created.projectId,
    operationId: 'continue-after-process-death'
  });
  assert.equal(continued.run.runFence.fenceEpoch, started.run.runFence.fenceEpoch + 1);
  const reconciled = await restarted.recoverEpisode({
    projectId: created.projectId,
    episodeIndex: 1,
    operationId: 'dead-process-extraction'
  });
  assert.equal(reconciled.status, 'succeeded');
  assert.equal(newTurnCalls, 0);
  const reconciledEpisode = (await restarted.getStatus({ projectId: created.projectId }))
    .episodeExtractions[0];
  assert.equal(reconciledEpisode.categories.every(({ attempts }) => (
    attempts.length === 1 && attempts[0].status === 'succeeded'
  )), true);
});

test('pause closes a merge waiter before it can claim after the active owner commits', async (context) => {
  let firstEntered;
  let releaseFirst;
  const entered = new Promise((resolve) => { firstEntered = resolve; });
  const gate = new Promise((resolve) => { releaseFirst = resolve; });
  const setup = await createReadyMergeFixture(context, async (invocation) => {
    firstEntered();
    await gate;
    return { operations: validMergeOperations(invocation) };
  });
  let peerAgentCalls = 0;
  const peer = createScreenplayPipelineSupervisor({
    workspace: createSoftwareWorkspace({
      softwareRoot: setup.fixture.softwareRoot,
      engineRoot: setup.fixture.engineRoot
    }),
    runMergeTurn: async (invocation) => {
      peerAgentCalls += 1;
      return { operations: validMergeOperations(invocation) };
    }
  });
  const active = setup.merge();
  await entered;
  const waiting = peer.mergeFirstBlock({
    projectId: setup.created.projectId,
    operationId: 'merge-waiter-before-pause',
    expectedPredecessor: null,
    expectedRunFence: setup.frozen.run.runFence
  }).then(
    () => ({ status: 'fulfilled' }),
    (error) => ({ status: 'rejected', code: error?.code })
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  const pausing = await setup.fixture.supervisor.pause({
    projectId: setup.created.projectId,
    operationId: 'pause-with-merge-waiter'
  });
  assert.equal(pausing.run.lifecycle, 'pausing');
  releaseFirst();
  assert.equal((await active).status, 'committed');
  assert.deepEqual(await waiting, { status: 'rejected', code: 'SCREENPLAY_RUN_PAUSED' });
  assert.equal(peerAgentCalls, 0);
  assert.equal((await setup.fixture.supervisor.getStatus({
    projectId: setup.created.projectId
  })).run.lifecycle, 'paused');
});

test('pause wins the post-admission race before a project merge claim is persisted', async (context) => {
  let readyEntered;
  let releaseReady;
  const entered = new Promise((resolve) => { readyEntered = resolve; });
  const gate = new Promise((resolve) => { releaseReady = resolve; });
  let mergeCalls = 0;
  const setup = await createReadyMergeFixture(context, async (invocation) => {
    mergeCalls += 1;
    return { operations: validMergeOperations(invocation) };
  }, {
    mergeMaybeFault: async (phase) => {
      if (phase === 'before_project_claim') {
        readyEntered();
        await gate;
      }
    }
  });
  const merging = setup.merge();
  assert.equal(await Promise.race([
    entered.then(() => 'before_project_claim'),
    merging.then(() => 'merge_finished')
  ]), 'before_project_claim');

  const pausing = await setup.fixture.supervisor.pause({
    projectId: setup.created.projectId,
    operationId: 'pause-between-admission-and-claim'
  });
  assert.equal(pausing.run.lifecycle, 'pausing');
  releaseReady();
  await assert.rejects(merging, { code: 'SCREENPLAY_RUN_PAUSED' });

  const paused = await setup.fixture.supervisor.getStatus({
    projectId: setup.created.projectId
  });
  assert.equal(paused.run.lifecycle, 'paused');
  assert.equal(paused.mergeBlocks[0].partitionRevision, null);
  assert.equal(paused.mergeBlocks[0].mergeExecution, undefined);
  assert.equal(mergeCalls, 0);
});

test('a contended project merge claim retries outside run control so Pause can drain', {
  timeout: 30_000
}, async (context) => {
  let mergePreClaimEntered;
  const mergeEntered = new Promise((resolve) => { mergePreClaimEntered = resolve; });
  let preClaimCount = 0;
  let mergeCalls = 0;
  const fixture = await createFixture(context, {
    runCategoryTurn: async (invocation) => ({
      output: {
        episodeIndex: invocation.episodeIndex,
        category: invocation.category,
        sourceFingerprint: invocation.sourceFingerprint,
        candidates: []
      },
      toolCalls: []
    }),
    runMergeTurn: async () => {
      mergeCalls += 1;
      return { operations: [] };
    },
    mergeMaybeFault: (phase) => {
      if (phase === 'before_project_claim') {
        preClaimCount += 1;
        if (preClaimCount === 1) mergePreClaimEntered();
      }
    }
  });
  const created = await fixture.supervisor.createProject({
    displayName: '争用 claim 时暂停',
    screenplay: {
      filename: 'contended-claim.txt',
      buffer: Buffer.from(screenplayEpisodes(7))
    }
  });
  const started = await fixture.supervisor.start({ projectId: created.projectId });
  for (let episodeIndex = 1; episodeIndex <= 7; episodeIndex += 1) {
    await fixture.supervisor.extractEpisode({
      projectId: created.projectId,
      episodeIndex,
      operationId: `contended-claim-extract-${episodeIndex}`
    });
  }
  const project = await fixture.workspace.getProject(created.projectId);
  const heldClaim = await acquireProjectMergeClaim(project.projectRoot, {
    blockId: 'external-owner',
    operationId: 'external-contended-owner',
    runFence: started.run.runFence
  });
  context.after(() => heldClaim.release().catch(() => undefined));
  const merging = fixture.supervisor.merge({
    projectId: created.projectId,
    blockId: 'block-001',
    operationId: 'contended-claim-block-001',
    expectedPredecessor: null,
    expectedRunFence: started.run.runFence
  }).then(
    () => ({ status: 'fulfilled' }),
    (error) => ({ status: 'rejected', code: error?.code })
  );
  await mergeEntered;

  const pause = fixture.supervisor.pause({
    projectId: created.projectId,
    operationId: 'pause-contended-project-claim'
  }).then(
    (value) => ({ status: 'fulfilled', value }),
    (error) => ({ status: 'rejected', code: error?.code })
  );
  const paused = await pause;
  await heldClaim.release();
  const mergeResult = await merging;

  assert.equal(paused.status, 'fulfilled');
  assert.equal(paused.value.run.lifecycle, 'pausing');
  assert.deepEqual(mergeResult, { status: 'rejected', code: 'SCREENPLAY_RUN_PAUSED' });
  assert.equal((await fixture.supervisor.getStatus({ projectId: created.projectId }))
    .run.lifecycle, 'paused');
  assert.equal(mergeCalls, 0);
});

test('common Chinese separators and episode-scene slug lines are recognized as original labels', async (context) => {
  const fixture = await createFixture(context);
  const created = await fixture.supervisor.createProject({
    displayName: '常见场标',
    screenplay: {
      filename: 'slug-lines.md',
      buffer: Buffer.from('# 第一集：启程\n1-3 仓库 夜 内\n众人集合。\n# 第十集—归航\n10-2 码头 日 外\n船只靠岸。')
    }
  });

  const status = await fixture.supervisor.getStatus({ projectId: created.projectId });

  assert.deepEqual(status.episodes.map((episode) => ({
    originalLabel: episode.originalLabel,
    sceneLabels: episode.scenes.map((scene) => scene.originalLabel)
  })), [
    { originalLabel: '# 第一集：启程', sceneLabels: ['1-3 仓库 夜 内'] },
    { originalLabel: '# 第十集—归航', sceneLabels: ['10-2 码头 日 外'] }
  ]);
});
