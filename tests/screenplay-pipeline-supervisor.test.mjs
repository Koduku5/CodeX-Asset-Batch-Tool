import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  currentScreenplayStoragePaths,
  projectOwnerPath
} from '../engine/scripts/lib/project-storage-layout.mjs';
import { createScreenplayPipelineSupervisor } from '../src/server/screenplay-pipeline-supervisor.mjs';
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
  extractDocxText, runCategoryTurn, reconcileCategoryTurn, categoryAttemptIdentity,
  runMergeTurn, partitionMaybeFault, mergeMaybeFault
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
    ...(controlledRunCategoryTurn ? { runCategoryTurn: controlledRunCategoryTurn } : {}),
    ...(reconcileCategoryTurn ? { reconcileCategoryTurn } : {}),
    ...(runMergeTurn ? { runMergeTurn } : {}),
    ...(mergeMaybeFault ? { mergeMaybeFault } : {}),
    ...(partitionMaybeFault ? { partitionMaybeFault } : {})
  });
  return { root, engineRoot, softwareRoot, workspace, supervisor };
};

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

test('the merge pool runs four projects and returns a completed project behind older ready peers', async (context) => {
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
      if (activeProjects.size === 4) releaseFirstWave();
      await firstWave;
      activeProjects.delete(projectId);
      return { operations: [] };
    }
  });

  const result = await scheduler.runScheduler({ operationId: 'run-five-project-merges' });

  assert.equal(result.maximumActiveMerges, 4);
  assert.equal(maximumActiveMerges, 4);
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

test('a ready merge uses its independent pool while a successor episode ticket is still active', async (context) => {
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
  const overlapped = await Promise.race([
    mergeStarted.then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), 250))
  ]);
  releaseEpisode();
  const result = await scheduling;

  assert.equal(overlapped, true);
  assert.equal(result.maximumActiveEpisodes, 1);
  assert.equal(result.maximumActiveMerges, 1);
  assert.deepEqual(mergedBlocks, ['block-001', 'block-002']);
});

test('episode grants advance ready projects fairly before a large project may borrow spare capacity', async (context) => {
  let releaseFirstWave;
  const firstWaveRelease = new Promise((resolve) => { releaseFirstWave = resolve; });
  const projectByFingerprint = new Map();
  const firstWaveTickets = new Set();
  let firstWaveSnapshot = null;
  const fixture = await createFixture(context, {
    runCategoryTurn: async (invocation) => {
      const projectId = projectByFingerprint.get(invocation.sourceFingerprint);
      const ticket = `${projectId}:${invocation.episodeIndex}`;
      firstWaveTickets.add(ticket);
      if (firstWaveTickets.size === 12 && firstWaveSnapshot === null) {
        firstWaveSnapshot = new Set(firstWaveTickets);
        releaseFirstWave();
      }
      await firstWaveRelease;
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

  const result = await fixture.supervisor.runScheduler({ operationId: 'run-fair-episode-projects' });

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

  const completed = await fixture.supervisor.runScheduler({ operationId: 'scheduler-replay' });
  const restarted = createScreenplayPipelineSupervisor({ workspace: fixture.workspace });
  const replayed = await restarted.runScheduler({ operationId: 'scheduler-replay' });

  assert.deepEqual(replayed, completed);
  assert.equal(categoryCalls, 5);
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

test('direct merge calls share the global four-ticket capacity authority', async (context) => {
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
  let reportFourStarted;
  const mergesRelease = new Promise((resolve) => { releaseMerges = resolve; });
  const fourStarted = new Promise((resolve) => { reportFourStarted = resolve; });
  const activeProjects = new Set();
  let mergeCalls = 0;
  let maximumActive = 0;
  const peer = createScreenplayPipelineSupervisor({
    workspace: fixture.workspace,
    runMergeTurn: async (invocation) => {
      mergeCalls += 1;
      activeProjects.add(projectByFingerprint.get(invocation.sourceFingerprint));
      maximumActive = Math.max(maximumActive, activeProjects.size);
      if (activeProjects.size === 4) reportFourStarted();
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
  await fourStarted;
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(mergeCalls, 4);
  releaseMerges();
  await Promise.all(merges);

  assert.equal(mergeCalls, 5);
  assert.equal(maximumActive, 4);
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
    referenceCandidateId: 'CAND-EP0001-CHAR-0001'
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
    prompt: 'merge test prompt\n'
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
    referenceCandidateId: 'CAND-EP0001-CHAR-0001'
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
  inputFingerprint: invocation.inputFingerprint,
  rulesFingerprint: invocation.rules.fingerprint
}, {
  type: 'group',
  category: 'props',
  candidateIds: ['CAND-EP0001-PROP-0001'],
  referenceCandidateId: 'CAND-EP0001-PROP-0001',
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
    referenceCandidateId: 'CAND-EP0001-CHAR-0001'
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
      attemptControls.push(control);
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
  assert.deepEqual(attemptControls, [{ attempt: 1, threadMode: 'initial' }, {
    attempt: 2, threadMode: 'new_thread'
  }, {
    attempt: 3, threadMode: 'new_thread'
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

  assert.deepEqual(invocations.map(({ category }) => category), [
    'characters', 'extras', 'scenes', 'props', 'creatures'
  ]);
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
  assert.deepEqual(
    await createScreenplayPipelineSupervisor({ workspace: fixture.workspace }).getStatus({
      projectId: created.projectId
    }),
    frozen
  );

  await assert.rejects(
    fixture.workspace.importScreenplay(created.projectId, {
      filename: 'source.txt',
      buffer: Buffer.from(`${original}\n换稿追加。`, 'utf8'),
      overwrite: true
    }),
    (error) => error?.code === 'SCREENPLAY_SOURCE_CHANGED'
      && /新建项目/u.test(error.message)
  );
  assert.deepEqual(
    await fixture.supervisor.getStatus({ projectId: created.projectId }),
    frozen
  );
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
  assert.deepEqual(await fixture.supervisor.getStatus({ projectId: created.projectId }), frozen);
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
  assert.equal(cancelled.run.lifecycle, 'cancel_requested');
  assert.deepEqual(await setup.fixture.supervisor.cancel({
    projectId: setup.created.projectId,
    operationId: 'upgrade-paused-to-cancel'
  }), cancelled);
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

test('a contended project merge claim retries outside run control so Pause can drain', async (context) => {
  let firstMergeEntered;
  let releaseFirstMerge;
  let secondPreClaimEntered;
  const firstEntered = new Promise((resolve) => { firstMergeEntered = resolve; });
  const firstGate = new Promise((resolve) => { releaseFirstMerge = resolve; });
  const secondEntered = new Promise((resolve) => { secondPreClaimEntered = resolve; });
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
      if (mergeCalls === 1) {
        firstMergeEntered();
        await firstGate;
      }
      return { operations: [] };
    },
    mergeMaybeFault: (phase) => {
      if (phase === 'before_project_claim') {
        preClaimCount += 1;
        if (preClaimCount === 2) secondPreClaimEntered();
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
  const firstMerge = fixture.supervisor.merge({
    projectId: created.projectId,
    blockId: 'block-001',
    operationId: 'contended-claim-block-001',
    expectedPredecessor: null,
    expectedRunFence: started.run.runFence
  });
  await firstEntered;
  const secondMerge = fixture.supervisor.merge({
    projectId: created.projectId,
    blockId: 'block-002',
    operationId: 'contended-claim-block-002',
    expectedPredecessor: null,
    expectedRunFence: started.run.runFence
  }).then(
    () => ({ status: 'fulfilled' }),
    (error) => ({ status: 'rejected', code: error?.code })
  );
  await secondEntered;

  const pause = fixture.supervisor.pause({
    projectId: created.projectId,
    operationId: 'pause-contended-project-claim'
  }).then(
    (value) => ({ status: 'fulfilled', value }),
    (error) => ({ status: 'rejected', code: error?.code })
  );
  const pauseEnteredPromptly = await Promise.race([
    pause.then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), 250))
  ]);
  releaseFirstMerge();
  assert.equal((await firstMerge).status, 'committed');
  const paused = await pause;
  await secondMerge;

  assert.equal(pauseEnteredPromptly, true);
  assert.equal(paused.status, 'fulfilled');
  assert.equal(paused.value.run.lifecycle, 'pausing');
  assert.equal((await fixture.supervisor.getStatus({ projectId: created.projectId }))
    .run.lifecycle, 'paused');
  assert.equal(mergeCalls, 1);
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
