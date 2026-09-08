import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createScreenplayPipelineSupervisor } from '../src/server/screenplay-pipeline-supervisor.mjs';
import { createSoftwareWorkspace } from '../src/server/software-workspace.mjs';
import {
  SCREENPLAY_WORLD_PROMPT_FIXTURE,
  installScreenplayAgentPromptFixtures
} from './fixtures/screenplay-agent-prompts.mjs';
import {
  currentScreenplayStoragePaths,
  projectOwnerPath
} from '../engine/scripts/lib/project-storage-layout.mjs';

const SCREENPLAY = [
  '第一集 完整世界',
  '第1场 钟楼',
  '林舟穿着深色外套，在雨夜登上钟楼。',
  '第二集 回声',
  '第2场 地下城',
  '地下城只在午夜回应钟声。'
].join('\n');

const expectedWorldTaskData = (approvedAssetQueue) => ({
  approvedAssetQueue,
  normalizedScreenplay: SCREENPLAY
});

const modelCapability = ({
  model = 'verified-model', contextWindowTokens = 8_192,
  outputReservationTokens = 1_024,
  contractRevision = 'app-server-model-capability-v1',
  tokenizerFingerprint = 'e'.repeat(64)
} = {}) => {
  const contract = {
    model, contractRevision, tokenizerFingerprint, contextWindowTokens, outputReservationTokens
  };
  return {
    ...contract,
    capabilityFingerprint: createHash('sha256')
      .update('ka-world-model-capability-v1\0', 'utf8')
      .update(JSON.stringify(contract), 'utf8')
      .digest('hex')
  };
};

const emptyCategoryTurn = async (invocation) => {
  const threadId = `${invocation.category}-thread-${invocation.attempt}`;
  const turnId = `${invocation.category}-turn-${invocation.attempt}`;
  await invocation.recordAttemptIdentity({ threadId, turnId });
  return {
    threadId,
    turnId,
    output: {
      episodeIndex: invocation.episodeIndex,
      category: invocation.category,
      sourceFingerprint: invocation.sourceFingerprint,
      ...(invocation.category === 'narrative' ? { narrativeEvents: [] } : { entities: [] })
    },
    toolCalls: []
  };
};

const createFixture = async (context, overrides = {}) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-screenplay-world-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const engineRoot = join(root, 'engine');
  const softwareRoot = join(root, 'software');
  await mkdir(join(engineRoot, 'assets'), { recursive: true });
  await writeFile(join(engineRoot, 'assets', 'catalog.json'), '{}\n', 'utf8');
  await installScreenplayAgentPromptFixtures(engineRoot);
  const workspace = createSoftwareWorkspace({ softwareRoot, engineRoot });
  const invocations = [];
  const measurements = [];
  const calls = { resolve: 0, measure: 0, run: 0, reconcile: 0 };
  const supervisorOptions = {
    workspace,
    worldTargetModel: 'verified-model',
    runCategoryTurn: emptyCategoryTurn,
    runMergeTurn: async () => ({ operations: [] }),
    resolveWorldModelCapability: async () => {
      calls.resolve += 1;
      return modelCapability();
    },
    measureWorldInvocation: async (request) => {
      calls.measure += 1;
      measurements.push(request);
      return {
        model: request.model,
        capabilityFingerprint: request.capabilityFingerprint,
        certainty: 'upper_bound',
        inputTokensUpperBound: 2_048
      };
    },
    runWorldTurn: async (invocation) => {
      calls.run += 1;
      invocations.push(invocation);
      await invocation.recordInvocationIdentity({
        threadId: 'world-thread-1', turnId: 'world-turn-1', threadMode: 'new_thread'
      });
      return {
        status: 'completed',
        threadId: 'world-thread-1',
        turnId: 'world-turn-1',
        output: { genre: ' 哥特奇幻 ', content: ' 雨夜钟声支配地下城。\r\n规则稳定。 ' },
        toolCalls: []
      };
    },
    reconcileWorldTurn: async () => {
      calls.reconcile += 1;
      throw new Error('unexpected reconciliation');
    },
    ...overrides
  };
  const supervisor = createScreenplayPipelineSupervisor(supervisorOptions);
  const created = await supervisor.createProject({
    displayName: `完整世界观-${Math.random()}`,
    screenplay: { filename: 'world.txt', buffer: Buffer.from(SCREENPLAY) }
  });
  return {
    calls, invocations, measurements, projectId: created.projectId, supervisor,
    supervisorOptions, workspace
  };
};

const completeAndSeal = async (fixture) => {
  const frozen = await fixture.supervisor.start({ projectId: fixture.projectId });
  for (const episodeIndex of [1, 2]) {
    await fixture.supervisor.extractEpisode({
      projectId: fixture.projectId,
      episodeIndex,
      operationId: `extract-world-${episodeIndex}`
    });
  }
  await fixture.supervisor.merge({
    projectId: fixture.projectId,
    blockId: 'block-001',
    operationId: 'merge-world',
    expectedPredecessor: null,
    expectedRunFence: frozen.mergeBlocks[0].runFence
  });
  const review = await fixture.supervisor.startReview({ projectId: fixture.projectId });
  return fixture.supervisor.sealReview({
    projectId: fixture.projectId,
    sourceRevision: review.draft.reference,
    operationId: 'seal-world'
  });
};

const completeThroughMerge = async (fixture) => {
  const frozen = await fixture.supervisor.start({ projectId: fixture.projectId });
  for (const episodeIndex of [1, 2]) {
    await fixture.supervisor.extractEpisode({
      projectId: fixture.projectId,
      episodeIndex,
      operationId: `extract-review-fence-${episodeIndex}`
    });
  }
  await fixture.supervisor.merge({
    projectId: fixture.projectId,
    blockId: 'block-001',
    operationId: 'merge-review-fence',
    expectedPredecessor: null,
    expectedRunFence: frozen.mergeBlocks[0].runFence
  });
};

test('world analysis semantics live in the editable asset instead of business JavaScript', async () => {
  const prompt = await readFile(
    join(process.cwd(), 'engine', 'assets', '剧本资产分析', '世界观.md'),
    'utf8'
  );
  assert.match(prompt, /taskData\.normalizedScreenplay/u);
  assert.match(prompt, /genre/u);
  assert.match(prompt, /content/u);
  const businessSources = (await Promise.all([
    'src/server/screenplay-pipeline-supervisor.mjs',
    'src/server/screenplay-pipeline/agent-prompt-resource.mjs',
    'src/server/screenplay-pipeline/world-overview-contracts.mjs',
    'src/server/screenplay-pipeline/world-overview-service.mjs'
  ].map((target) => readFile(join(process.cwd(), target), 'utf8')))).join('\n');
  for (const semanticLine of prompt.split(/\r?\n/u).filter((line) => line.length >= 20)) {
    assert.equal(businessSources.includes(semanticLine), false, semanticLine);
  }
});

test('world overview stays behind the formal identity seal and binds the complete screenplay once', async (context) => {
  const evidenceText = '林舟';
  const fixture = await createFixture(context, {
    runCategoryTurn: async (invocation) => {
      const threadId = `${invocation.category}-thread-${invocation.attempt}`;
      const turnId = `${invocation.category}-turn-${invocation.attempt}`;
      await invocation.recordAttemptIdentity({ threadId, turnId });
      return {
        threadId,
        turnId,
        output: {
          episodeIndex: invocation.episodeIndex,
          category: invocation.category,
          sourceFingerprint: invocation.sourceFingerprint,
          ...(invocation.category === 'narrative' ? { narrativeEvents: [] } : { entities: invocation.episodeIndex === 1 && invocation.category === 'characters'
            ? [{
                name: '林舟',
                aliases: [],
                evidence: [{ sceneIndex: 1, text: evidenceText }],
                visualForms: [{
                  proposedName: '林舟',
                  scriptSetting: '深色外套',
                  evidence: [{ sceneIndex: 1, text: evidenceText }],
                  occurrenceFacts: [{ sceneIndex: 1, text: evidenceText }]
                }]
              }]
            : [] })
        },
        toolCalls: []
      };
    },
    runMergeTurn: async (invocation) => {
      const candidates = invocation.candidates;
      return {
        operations: candidates.length === 0 ? [] : [{
          type: 'group',
          category: 'characters',
          candidateIds: candidates.map(({ candidateId }) => candidateId),
          referenceCandidateId: candidates[0].candidateId,
          identityCandidateId: candidates[0].candidateId,
          entityId: '',
          visualId: '',
          visualVersion: 0,
          decision: 'new',
          reviewReasons: [],
          inputFingerprint: invocation.inputFingerprint,
          rulesFingerprint: invocation.rulesFingerprint
        }]
      };
    }
  });
  await assert.rejects(
    fixture.supervisor.generateWorldOverview({
      projectId: fixture.projectId,
      operationId: 'world-before-seal'
    }),
    { code: 'WORLD_OVERVIEW_IDENTITY_NOT_SEALED' }
  );
  assert.deepEqual(fixture.calls, { resolve: 0, measure: 0, run: 0, reconcile: 0 });

  const approvedAssetQueue = await completeAndSeal(fixture);
  assert.deepEqual(approvedAssetQueue.assets.map((asset) => ({
    assetId: asset.assetId,
    assetName: asset.assetName,
    category: asset.category,
    scriptSetting: asset.scriptSetting,
    candidateIds: asset.candidateIds
  })), [{
    assetId: 'CHAR-001-EP1',
    assetName: '林舟',
    category: 'characters',
    scriptSetting: '深色外套',
    candidateIds: ['CAND-EP0001-CHAR-0001']
  }]);
  const result = await fixture.supervisor.generateWorldOverview({
    projectId: fixture.projectId,
    operationId: 'world-after-seal'
  });

  assert.deepEqual(result, {
    genre: '哥特奇幻',
    content: '雨夜钟声支配地下城。\n规则稳定。'
  });
  assert.deepEqual(fixture.calls, { resolve: 1, measure: 1, run: 1, reconcile: 0 });
  assert.equal(fixture.invocations.length, 1);
  const invocation = fixture.invocations[0];
  assert.equal(invocation.prompt, SCREENPLAY_WORLD_PROMPT_FIXTURE);
  assert.deepEqual(invocation.taskData, expectedWorldTaskData(approvedAssetQueue));
  assert.deepEqual(invocation.outputSchema, {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'https://ka.local/schemas/screenplay-world-overview/v1',
    type: 'object',
    additionalProperties: false,
    properties: {
      genre: { type: 'string', minLength: 1, maxLength: 200, pattern: '\\S' },
      content: { type: 'string', minLength: 1, maxLength: 20000, pattern: '\\S' }
    },
    required: ['genre', 'content']
  });
  assert.equal(invocation.model, 'verified-model');
  assert.equal(invocation.operationId, 'world-after-seal');
  assert.deepEqual(fixture.measurements[0], {
    model: 'verified-model',
    capabilityFingerprint: invocation.capabilityFingerprint,
    prompt: invocation.prompt,
    taskData: invocation.taskData,
    outputSchema: invocation.outputSchema
  });
});

test('cancel permanently fences review initialization, edits, undo, and formal identity seal', async (context) => {
  const fixture = await createFixture(context);
  await completeThroughMerge(fixture);
  const review = await fixture.supervisor.startReview({ projectId: fixture.projectId });
  const project = await fixture.workspace.getProject(fixture.projectId);
  const storage = currentScreenplayStoragePaths(
    projectOwnerPath(project.projectRoot, 'screenplay')
  );
  const reviewCurrentBeforeCancel = await readFile(storage.identityReviewCurrent, 'utf8');

  await fixture.supervisor.cancel({
    projectId: fixture.projectId,
    operationId: 'cancel-before-review-write'
  });

  await assert.rejects(
    fixture.supervisor.startReview({ projectId: fixture.projectId }),
    { code: 'SCREENPLAY_RUN_CANCELLED' }
  );
  await assert.rejects(fixture.supervisor.applyReviewCommand({
    projectId: fixture.projectId,
    sourceRevision: review.draft.reference,
    operationId: 'cancelled-review-edit',
    command: { type: 'confirm', draftAssetId: 'missing' }
  }), { code: 'SCREENPLAY_RUN_CANCELLED' });
  await assert.rejects(fixture.supervisor.undoReview({
    projectId: fixture.projectId,
    sourceRevision: review.draft.reference,
    operationId: 'cancelled-review-undo'
  }), { code: 'SCREENPLAY_RUN_CANCELLED' });
  await assert.rejects(fixture.supervisor.sealReview({
    projectId: fixture.projectId,
    sourceRevision: review.draft.reference,
    operationId: 'cancelled-review-seal'
  }), { code: 'SCREENPLAY_RUN_CANCELLED' });

  assert.equal(await readFile(storage.identityReviewCurrent, 'utf8'), reviewCurrentBeforeCancel);
  await assert.rejects(access(storage.identitySealCurrent), (error) => error?.code === 'ENOENT');
});

test('merge never retries an exact turn whose terminal outcome is unknown', async (context) => {
  let turns = 0;
  const fixture = await createFixture(context, {
    runCategoryTurn: async (invocation) => {
      const result = await emptyCategoryTurn(invocation);
      if (invocation.episodeIndex === 1 && invocation.category === 'characters') {
        const evidence = [{ sceneIndex: 1, text: '林舟' }];
        result.output.entities = [{ name: '林舟', aliases: [], evidence,
          visualForms: [{ proposedName: '林舟', scriptSetting: '深色外套', evidence, occurrenceFacts: evidence }] }];
      }
      return result;
    },
    runMergeTurn: async (_invocation, control) => {
      turns += 1;
      const identity = {
        threadId: 'merge-thread-unknown',
        turnId: 'merge-turn-unknown'
      };
      await control.recordInvocationIdentity(identity);
      throw Object.assign(new Error('remote merge turn may still be running'), {
        code: 'CODEX_TURN_OUTCOME_UNKNOWN',
        outcomeUnknown: true,
        ...identity
      });
    }
  });
  const frozen = await fixture.supervisor.start({ projectId: fixture.projectId });
  for (const episodeIndex of [1, 2]) {
    await fixture.supervisor.extractEpisode({
      projectId: fixture.projectId,
      episodeIndex,
      operationId: `extract-unknown-merge-${episodeIndex}`
    });
  }
  const request = {
    projectId: fixture.projectId,
    blockId: 'block-001',
    operationId: 'merge-unknown-outcome',
    expectedPredecessor: null,
    expectedRunFence: frozen.mergeBlocks[0].runFence
  };

  await assert.rejects(fixture.supervisor.merge(request), {
    code: 'MERGE_TURN_OUTCOME_UNKNOWN',
    outcomeUnknown: true,
    threadId: 'merge-thread-unknown',
    turnId: 'merge-turn-unknown'
  });
  await assert.rejects(fixture.supervisor.merge(request), {
    code: 'MERGE_TURN_OUTCOME_UNKNOWN'
  });
  assert.equal(turns, 1);
});

test('cancel fences a returned world turn before any post-cancel terminal or CURRENT write', async (context) => {
  let releaseTurn;
  let identityPersisted;
  const gate = new Promise((resolve) => { releaseTurn = resolve; });
  const entered = new Promise((resolve) => { identityPersisted = resolve; });
  const fixture = await createFixture(context, {
    runWorldTurn: async (invocation) => {
      await invocation.recordInvocationIdentity({
        threadId: 'world-cancel-thread',
        turnId: 'world-cancel-turn',
        threadMode: 'new_thread'
      });
      identityPersisted();
      await gate;
      return {
        status: 'completed',
        threadId: 'world-cancel-thread',
        turnId: 'world-cancel-turn',
        output: { genre: '悬疑', content: '取消后不得提交。' },
        toolCalls: []
      };
    }
  });
  await completeAndSeal(fixture);
  const running = fixture.supervisor.generateWorldOverview({
    projectId: fixture.projectId,
    operationId: 'world-cancel-before-publish'
  });
  await entered;

  await fixture.supervisor.cancel({
    projectId: fixture.projectId,
    operationId: 'cancel-active-world'
  });
  releaseTurn();
  await assert.rejects(running, { code: 'SCREENPLAY_RUN_FENCE_RETIRED' });

  const project = await fixture.workspace.getProject(fixture.projectId);
  const storage = currentScreenplayStoragePaths(
    projectOwnerPath(project.projectRoot, 'screenplay')
  );
  await assert.rejects(access(storage.worldOverviewCurrent), (error) => error?.code === 'ENOENT');
});

test('the first world attempt rejects a port that reuses an existing thread', async (context) => {
  let requestedMode = null;
  const fixture = await createFixture(context, {
    runWorldTurn: async (invocation) => {
      requestedMode = invocation.threadMode;
      await invocation.recordInvocationIdentity({
        threadId: 'preexisting-world-thread',
        turnId: 'world-first-turn',
        threadMode: 'existing_thread'
      });
      return {
        status: 'completed',
        threadId: 'preexisting-world-thread',
        turnId: 'world-first-turn',
        output: { genre: '错误', content: '污染了已有 thread。' },
        toolCalls: []
      };
    }
  });
  await completeAndSeal(fixture);

  await assert.rejects(fixture.supervisor.generateWorldOverview({
    projectId: fixture.projectId,
    operationId: 'world-first-thread-must-be-new'
  }), { code: 'WORLD_OVERVIEW_THREAD_NOT_CREATED' });
  assert.equal(requestedMode, 'new_thread');
});

test('each of at most three world turns uses a new thread and the current editable prompt', async (context) => {
  const seen = [];
  let editablePromptPath;
  const fixture = await createFixture(context, {
    runWorldTurn: async (invocation) => {
      seen.push(invocation);
      const threadId = `world-thread-${invocation.attempt}`;
      const turnId = `world-turn-${invocation.attempt}`;
      await invocation.recordInvocationIdentity({ threadId, turnId, threadMode: 'new_thread' });
      if (invocation.attempt < 3) {
        await writeFile(editablePromptPath, `world retry ${invocation.attempt} prompt\n`, 'utf8');
        return { status: 'failed', threadId, turnId, output: null, toolCalls: [] };
      }
      return {
        status: 'completed',
        threadId,
        turnId,
        output: { genre: '奇幻', content: '第三次 turn 完成。' },
        toolCalls: []
      };
    }
  });
  editablePromptPath = join(
    fixture.workspace.sharedAssetsRoot, '剧本资产分析', '世界观.md'
  );
  const approvedAssetQueue = await completeAndSeal(fixture);

  assert.deepEqual(await fixture.supervisor.generateWorldOverview({
    projectId: fixture.projectId,
    operationId: 'world-live-prompt-retries'
  }), { genre: '奇幻', content: '第三次 turn 完成。' });
  assert.deepEqual(seen.map(({ attempt, threadMode, prompt }) => ({
    attempt, threadMode, prompt
  })), [{
    attempt: 1,
    threadMode: 'new_thread',
    prompt: SCREENPLAY_WORLD_PROMPT_FIXTURE
  }, {
    attempt: 2,
    threadMode: 'new_thread',
    prompt: 'world retry 1 prompt\n'
  }, {
    attempt: 3,
    threadMode: 'new_thread',
    prompt: 'world retry 2 prompt\n'
  }]);
  for (const invocation of seen) {
    assert.deepEqual(invocation.taskData, expectedWorldTaskData(approvedAssetQueue));
  }
  const taskData = expectedWorldTaskData(approvedAssetQueue);
  assert.deepEqual(fixture.measurements.map(({ prompt, taskData }) => ({ prompt, taskData })), [
    { prompt: SCREENPLAY_WORLD_PROMPT_FIXTURE, taskData },
    { prompt: 'world retry 1 prompt\n', taskData },
    { prompt: 'world retry 2 prompt\n', taskData }
  ]);
});

test('a trustworthy terminal turn error retries in a new thread while outcome-unknown errors do not', async (context) => {
  const seen = [];
  const fixture = await createFixture(context, {
    runWorldTurn: async (invocation) => {
      seen.push({ attempt: invocation.attempt, threadMode: invocation.threadMode });
      const identity = {
        threadId: `known-failure-thread-${invocation.attempt}`,
        turnId: `known-failure-turn-${invocation.attempt}`,
        threadMode: 'new_thread'
      };
      await invocation.recordInvocationIdentity(identity);
      if (invocation.attempt === 1) {
        throw Object.assign(new Error('terminal failure confirmed by the Agent port'), {
          code: 'WORLD_AGENT_KNOWN_TERMINAL_FAILURE',
          outcomeUnknown: false,
          ...identity
        });
      }
      return {
        status: 'completed',
        ...identity,
        output: { genre: '悬疑', content: '已在新 thread 恢复。' },
        toolCalls: []
      };
    }
  });
  await completeAndSeal(fixture);

  assert.deepEqual(await fixture.supervisor.generateWorldOverview({
    projectId: fixture.projectId,
    operationId: 'world-known-terminal-retry'
  }), { genre: '悬疑', content: '已在新 thread 恢复。' });
  assert.deepEqual(seen, [
    { attempt: 1, threadMode: 'new_thread' },
    { attempt: 2, threadMode: 'new_thread' }
  ]);
});

test('a world retry cannot reuse an earlier thread identity', async (context) => {
  const fixture = await createFixture(context, {
    runWorldTurn: async (invocation) => {
      const identity = {
        threadId: 'reused-world-thread',
        turnId: `world-turn-${invocation.attempt}`,
        threadMode: 'new_thread'
      };
      await invocation.recordInvocationIdentity(identity);
      return invocation.attempt === 1
        ? { status: 'failed', ...identity, output: null, toolCalls: [] }
        : {
            status: 'completed',
            ...identity,
            output: { genre: '错误', content: '复用了旧 thread。' },
            toolCalls: []
          };
    }
  });
  await completeAndSeal(fixture);

  await assert.rejects(fixture.supervisor.generateWorldOverview({
    projectId: fixture.projectId,
    operationId: 'world-reused-thread'
  }), { code: 'WORLD_OVERVIEW_THREAD_REUSED' });
});

test('pause between a terminal failure and retry preparation cannot create a new attempt', async (context) => {
  let releaseRetryPreparation;
  let reportRetryPreparation;
  const retryPreparationReleased = new Promise((resolve) => {
    releaseRetryPreparation = resolve;
  });
  const retryPreparationStarted = new Promise((resolve) => {
    reportRetryPreparation = resolve;
  });
  let measurements = 0;
  let worldTurns = 0;
  const fixture = await createFixture(context, {
    measureWorldInvocation: async ({ model, capabilityFingerprint }) => {
      measurements += 1;
      if (measurements === 2) {
        reportRetryPreparation();
        await retryPreparationReleased;
      }
      return {
        model,
        capabilityFingerprint,
        certainty: 'upper_bound',
        inputTokensUpperBound: 2_048
      };
    },
    runWorldTurn: async (invocation) => {
      worldTurns += 1;
      const identity = {
        threadId: `paused-retry-thread-${invocation.attempt}`,
        turnId: `paused-retry-turn-${invocation.attempt}`,
        threadMode: 'new_thread'
      };
      await invocation.recordInvocationIdentity(identity);
      return { status: 'failed', ...identity, output: null, toolCalls: [] };
    }
  });
  await completeAndSeal(fixture);

  const running = fixture.supervisor.generateWorldOverview({
    projectId: fixture.projectId,
    operationId: 'world-pause-before-retry'
  });
  await retryPreparationStarted;
  await fixture.supervisor.pause({
    projectId: fixture.projectId,
    operationId: 'pause-world-before-retry'
  });
  releaseRetryPreparation();

  await assert.rejects(running, { code: 'SCREENPLAY_RUN_PAUSED' });
  assert.equal(worldTurns, 1);
  const project = await fixture.workspace.getProject(fixture.projectId);
  const storage = currentScreenplayStoragePaths(
    projectOwnerPath(project.projectRoot, 'screenplay')
  );
  const transaction = JSON.parse(await readFile(storage.worldOverviewTransaction, 'utf8'));
  assert.equal(transaction.attempt, 1);
  assert.equal(transaction.phase, 'running');
  assert.equal((await fixture.supervisor.getStatus({
    projectId: fixture.projectId
  })).run.lifecycle, 'paused');
});

test('committed world data excludes prompt binding metadata and survives later prompt edits', async (context) => {
  const fixture = await createFixture(context);
  await completeAndSeal(fixture);
  const request = {
    projectId: fixture.projectId,
    operationId: 'world-prompt-independent-commit'
  };
  const committed = await fixture.supervisor.generateWorldOverview(request);
  const callsAfterCommit = structuredClone(fixture.calls);
  const project = await fixture.workspace.getProject(fixture.projectId);
  const storage = currentScreenplayStoragePaths(projectOwnerPath(project.projectRoot, 'screenplay'));
  const revisionNames = await readdir(storage.worldOverviewRevisions);
  assert.equal(revisionNames.length, 1);
  const revision = JSON.parse(await readFile(
    join(storage.worldOverviewRevisions, revisionNames[0]), 'utf8'
  ));
  for (const forbidden of [
    'prompt', 'taskData', 'templateRevision', 'inputFingerprint', 'version'
  ]) {
    assert.equal(Object.hasOwn(revision, forbidden), false, forbidden);
  }
  assert.equal(JSON.stringify(revision).includes(SCREENPLAY_WORLD_PROMPT_FIXTURE.trim()), false);

  await writeFile(
    join(fixture.workspace.sharedAssetsRoot, '剧本资产分析', '世界观.md'),
    'completely different prompt after commit\n',
    'utf8'
  );
  const restarted = createScreenplayPipelineSupervisor({
    ...fixture.supervisorOptions,
    resolveWorldModelCapability: async () => {
      throw new Error('completed results must not resolve capacity again');
    },
    measureWorldInvocation: async () => {
      throw new Error('completed results must not be measured again');
    },
    runWorldTurn: async () => {
      throw new Error('completed results must not start another turn');
    }
  });
  assert.deepEqual(await restarted.generateWorldOverview(request), committed);
  assert.deepEqual(fixture.calls, callsAfterCommit);
});

test('a committed revision cannot forge new-thread proof even with a recomputed hash', async (context) => {
  const fixture = await createFixture(context);
  await completeAndSeal(fixture);
  const request = {
    projectId: fixture.projectId,
    operationId: 'world-revision-thread-proof'
  };
  await fixture.supervisor.generateWorldOverview(request);
  const project = await fixture.workspace.getProject(fixture.projectId);
  const storage = currentScreenplayStoragePaths(projectOwnerPath(project.projectRoot, 'screenplay'));
  const [revisionName] = await readdir(storage.worldOverviewRevisions);
  const revisionPath = join(storage.worldOverviewRevisions, revisionName);
  const revision = JSON.parse(await readFile(revisionPath, 'utf8'));
  revision.invocation.threadMode = 'existing_thread';
  const { worldHash: _discardedHash, ...payload } = revision;
  revision.worldHash = createHash('sha256').update(JSON.stringify(payload), 'utf8').digest('hex');
  await writeFile(revisionPath, `${JSON.stringify(revision, null, 2)}\n`, 'utf8');
  const current = JSON.parse(await readFile(storage.worldOverviewCurrent, 'utf8'));
  current.worldHash = revision.worldHash;
  await writeFile(storage.worldOverviewCurrent, `${JSON.stringify(current, null, 2)}\n`, 'utf8');

  const restarted = createScreenplayPipelineSupervisor(fixture.supervisorOptions);
  await assert.rejects(restarted.generateWorldOverview(request), {
    code: 'WORLD_OVERVIEW_STATE_INVALID'
  });
});

test('persisted normalized text cannot be forged independently of the frozen source bytes', async (context) => {
  const fixture = await createFixture(context);
  await completeAndSeal(fixture);
  const project = await fixture.workspace.getProject(fixture.projectId);
  const storage = currentScreenplayStoragePaths(projectOwnerPath(project.projectRoot, 'screenplay'));
  const persisted = JSON.parse(await readFile(storage.readingProgress, 'utf8'));
  persisted.normalizedText = persisted.normalizedText.replace('雨夜', '晴日');
  assert.equal(Buffer.byteLength(persisted.normalizedText), persisted.normalizedByteLength);
  await writeFile(storage.readingProgress, `${JSON.stringify(persisted, null, 2)}\n`, 'utf8');

  await assert.rejects(fixture.supervisor.generateWorldOverview({
    projectId: fixture.projectId,
    operationId: 'world-forged-normalized-text'
  }), { code: 'SCREENPLAY_SOURCE_CHANGED' });
  assert.equal(fixture.calls.run, 0);
});

test('a capability contract for a model other than the configured target fails before measurement or Agent use', async (context) => {
  let capabilityCalls = 0;
  const fixture = await createFixture(context, {
    resolveWorldModelCapability: async (request) => {
      capabilityCalls += 1;
      assert.deepEqual(request, { model: 'verified-model' });
      return modelCapability({ model: 'different-model' });
    }
  });
  await completeAndSeal(fixture);

  await assert.rejects(fixture.supervisor.generateWorldOverview({
    projectId: fixture.projectId,
    operationId: 'world-wrong-model-capability'
  }), { code: 'WORLD_OVERVIEW_MODEL_CAPABILITY_MISMATCH' });
  assert.equal(capabilityCalls, 1);
  assert.equal(fixture.calls.measure, 0);
  assert.equal(fixture.calls.run, 0);
});

test('Agent output cannot forge genre and content through inherited external state', async (context) => {
  const fixture = await createFixture(context, {
    runWorldTurn: async (invocation) => {
      const threadId = `world-prototype-thread-${invocation.attempt}`;
      const turnId = `world-prototype-turn-${invocation.attempt}`;
      await invocation.recordInvocationIdentity({
        threadId, turnId, threadMode: 'new_thread'
      });
      return {
        status: 'completed',
        threadId,
        turnId,
        output: Object.create({ genre: '伪造题材', content: '伪造世界观' }),
        toolCalls: []
      };
    }
  });
  await completeAndSeal(fixture);

  await assert.rejects(fixture.supervisor.generateWorldOverview({
    projectId: fixture.projectId,
    operationId: 'world-prototype-forgery'
  }), { code: 'WORLD_OVERVIEW_AGENT_OUTPUT_INVALID' });
});

test('the Agent port cannot mutate the bound screenplay schema invocation before host commit', async (context) => {
  const fixture = await createFixture(context, {
    runWorldTurn: async (invocation) => {
      await invocation.recordInvocationIdentity({
        threadId: 'world-tamper-thread', turnId: 'world-tamper-turn', threadMode: 'new_thread'
      });
      invocation.outputSchema.properties.content.maxLength = 1;
      return {
        status: 'completed',
        threadId: 'world-tamper-thread',
        turnId: 'world-tamper-turn',
        output: { genre: '奇幻', content: '被篡改 schema 不应提交' },
        toolCalls: []
      };
    }
  });
  await completeAndSeal(fixture);

  await assert.rejects(fixture.supervisor.generateWorldOverview({
    projectId: fixture.projectId,
    operationId: 'world-invocation-tamper'
  }), { code: 'WORLD_OVERVIEW_INVOCATION_TAMPERED' });
});

test('a completed world operation replays its persisted result without another capacity or Agent call', async (context) => {
  const fixture = await createFixture(context);
  await completeAndSeal(fixture);
  const request = {
    projectId: fixture.projectId,
    operationId: 'world-idempotent-replay'
  };

  const first = await fixture.supervisor.generateWorldOverview(request);
  const replay = await fixture.supervisor.generateWorldOverview(request);

  assert.deepEqual(replay, first);
  assert.deepEqual(fixture.calls, { resolve: 1, measure: 1, run: 1, reconcile: 0 });
});

test('recovery after revision installation switches CURRENT without a second Agent turn', async (context) => {
  let injected = false;
  const fixture = await createFixture(context, {
    worldMaybeFault: async (point) => {
      if (!injected && point === 'after_world_revision_installed') {
        injected = true;
        throw Object.assign(new Error(`injected ${point}`), { code: 'INJECTED_WORLD_CRASH' });
      }
    }
  });
  await completeAndSeal(fixture);
  const request = {
    projectId: fixture.projectId,
    operationId: 'world-recover-installed-revision'
  };
  await assert.rejects(fixture.supervisor.generateWorldOverview(request), {
    code: 'INJECTED_WORLD_CRASH'
  });

  const restarted = createScreenplayPipelineSupervisor(fixture.supervisorOptions);
  const recovered = await restarted.generateWorldOverview(request);

  assert.deepEqual(recovered, {
    genre: '哥特奇幻',
    content: '雨夜钟声支配地下城。\n规则稳定。'
  });
  assert.equal(fixture.calls.run, 1);
  const project = await fixture.workspace.getProject(fixture.projectId);
  const storage = currentScreenplayStoragePaths(projectOwnerPath(project.projectRoot, 'screenplay'));
  assert.equal((await readdir(storage.worldOverviewRevisions)).length, 1);
  assert.deepEqual(JSON.parse(await readFile(storage.worldOverview, 'utf8')), recovered);
});

test('CURRENT and fixed overview projection crash windows recover without another Agent turn', async (context) => {
  for (const faultPoint of ['after_world_current_switched', 'after_world_overview_projected']) {
    await context.test(faultPoint, async () => {
      let injected = false;
      const fixture = await createFixture(context, {
        worldMaybeFault: async (point) => {
          if (!injected && point === faultPoint) {
            injected = true;
            throw Object.assign(new Error(`injected ${point}`), { code: 'INJECTED_WORLD_CRASH' });
          }
        }
      });
      await completeAndSeal(fixture);
      const request = {
        projectId: fixture.projectId,
        operationId: `world-recover-${faultPoint}`
      };
      await assert.rejects(fixture.supervisor.generateWorldOverview(request), {
        code: 'INJECTED_WORLD_CRASH'
      });
      const restarted = createScreenplayPipelineSupervisor(fixture.supervisorOptions);
      const recovered = await restarted.generateWorldOverview(request);
      assert.equal(fixture.calls.run, 1);
      const project = await fixture.workspace.getProject(fixture.projectId);
      const storage = currentScreenplayStoragePaths(projectOwnerPath(project.projectRoot, 'screenplay'));
      assert.deepEqual(JSON.parse(await readFile(storage.worldOverview, 'utf8')), recovered);
      await assert.rejects(access(storage.worldOverviewTransaction), { code: 'ENOENT' });
    });
  }
});

test('recovery after exact invocation persistence reconciles that turn and never starts another', async (context) => {
  let injected = false;
  let approvedAssetQueue;
  const fixture = await createFixture(context, {
    reconcileWorldTurn: async (request) => {
      assert.equal(request.operationId, 'world-reconcile-exact-turn');
      assert.equal(request.threadId, 'world-thread-1');
      assert.equal(request.turnId, 'world-turn-1');
      assert.equal(request.prompt, SCREENPLAY_WORLD_PROMPT_FIXTURE);
      assert.deepEqual(request.taskData, expectedWorldTaskData(approvedAssetQueue));
      return {
        status: 'completed',
        threadId: request.threadId,
        turnId: request.turnId,
        output: { genre: '哥特奇幻', content: '由同一 turn 对账恢复。' },
        toolCalls: []
      };
    },
    worldMaybeFault: async (point) => {
      if (!injected && point === 'after_world_invocation_identity_persisted') {
        injected = true;
        throw Object.assign(new Error(`injected ${point}`), { code: 'INJECTED_WORLD_CRASH' });
      }
    }
  });
  const originalReconcile = fixture.supervisorOptions.reconcileWorldTurn;
  fixture.supervisorOptions.reconcileWorldTurn = async (request) => {
    fixture.calls.reconcile += 1;
    return originalReconcile(request);
  };
  approvedAssetQueue = await completeAndSeal(fixture);
  const request = {
    projectId: fixture.projectId,
    operationId: 'world-reconcile-exact-turn'
  };
  await assert.rejects(fixture.supervisor.generateWorldOverview(request), {
    code: 'INJECTED_WORLD_CRASH'
  });
  await writeFile(
    join(fixture.workspace.sharedAssetsRoot, '剧本资产分析', '世界观.md'),
    'edited after the exact turn started\n',
    'utf8'
  );

  const restarted = createScreenplayPipelineSupervisor(fixture.supervisorOptions);
  const recovered = await restarted.generateWorldOverview(request);

  assert.deepEqual(recovered, {
    genre: '哥特奇幻',
    content: '由同一 turn 对账恢复。'
  });
  assert.equal(fixture.calls.run, 1);
  assert.equal(fixture.calls.reconcile, 1);
  assert.equal(fixture.calls.resolve, 1);
  assert.equal(fixture.calls.measure, 1);
});

test('an exact turn with an unknown outcome is reconciled but never blindly replayed', async (context) => {
  let runCalls = 0;
  const fixture = await createFixture(context, {
    runWorldTurn: async (invocation) => {
      runCalls += 1;
      if (runCalls > 1) throw new Error('must not blindly replay an outcome-unknown turn');
      const identity = {
        threadId: 'world-unknown-thread',
        turnId: 'world-unknown-turn',
        threadMode: 'new_thread'
      };
      await invocation.recordInvocationIdentity(identity);
      throw Object.assign(new Error('transport ended without a trustworthy terminal event'), {
        code: 'WORLD_TRANSPORT_OUTCOME_UNKNOWN',
        outcomeUnknown: true,
        ...identity
      });
    },
    reconcileWorldTurn: async (request) => ({
      status: 'unknown',
      threadId: request.threadId,
      turnId: request.turnId
    })
  });
  await completeAndSeal(fixture);
  const request = {
    projectId: fixture.projectId,
    operationId: 'world-outcome-unknown-no-replay'
  };
  await assert.rejects(fixture.supervisor.generateWorldOverview(request), {
    code: 'WORLD_TRANSPORT_OUTCOME_UNKNOWN'
  });

  const restarted = createScreenplayPipelineSupervisor(fixture.supervisorOptions);
  await assert.rejects(restarted.generateWorldOverview(request), {
    code: 'WORLD_OVERVIEW_INVOCATION_OUTCOME_UNKNOWN'
  });
  assert.equal(runCalls, 1);
});

test('a returned unknown status requires exact reconciliation without a retry turn', async (context) => {
  let runCalls = 0;
  let reconcileCalls = 0;
  const fixture = await createFixture(context, {
    runWorldTurn: async (invocation) => {
      runCalls += 1;
      const identity = {
        threadId: 'world-returned-unknown-thread',
        turnId: 'world-returned-unknown-turn',
        threadMode: 'new_thread'
      };
      await invocation.recordInvocationIdentity(identity);
      return { status: 'unknown', ...identity };
    },
    reconcileWorldTurn: async (request) => {
      reconcileCalls += 1;
      return {
        status: 'completed',
        threadId: request.threadId,
        turnId: request.turnId,
        output: { genre: '科幻', content: '由 exact turn 对账恢复。' },
        toolCalls: []
      };
    }
  });
  await completeAndSeal(fixture);
  const request = {
    projectId: fixture.projectId,
    operationId: 'world-returned-unknown-reconcile'
  };

  await assert.rejects(fixture.supervisor.generateWorldOverview(request), {
    code: 'WORLD_OVERVIEW_INVOCATION_OUTCOME_UNKNOWN'
  });
  assert.equal(runCalls, 1);

  const restarted = createScreenplayPipelineSupervisor(fixture.supervisorOptions);
  assert.deepEqual(await restarted.generateWorldOverview(request), {
    genre: '科幻', content: '由 exact turn 对账恢复。'
  });
  assert.equal(runCalls, 1);
  assert.equal(reconcileCalls, 1);
});

test('recovery after dispatch persistence proves no turn started and resumes the same operation once', async (context) => {
  let injected = false;
  let operationReconciliations = 0;
  const fixture = await createFixture(context, {
    reconcileWorldOperation: async (request) => {
      operationReconciliations += 1;
      assert.equal(request.operationId, 'world-recover-dispatch');
      return { status: 'not_started' };
    },
    worldMaybeFault: async (point) => {
      if (!injected && point === 'after_world_dispatch_persisted') {
        injected = true;
        throw Object.assign(new Error(`injected ${point}`), { code: 'INJECTED_WORLD_CRASH' });
      }
    }
  });
  await completeAndSeal(fixture);
  const request = { projectId: fixture.projectId, operationId: 'world-recover-dispatch' };
  await assert.rejects(fixture.supervisor.generateWorldOverview(request), {
    code: 'INJECTED_WORLD_CRASH'
  });
  assert.equal(fixture.calls.run, 0);
  await writeFile(
    join(fixture.workspace.sharedAssetsRoot, '剧本资产分析', '世界观.md'),
    'prompt after ledger proves not started\n',
    'utf8'
  );

  const restarted = createScreenplayPipelineSupervisor(fixture.supervisorOptions);
  assert.deepEqual(await restarted.generateWorldOverview(request), {
    genre: '哥特奇幻', content: '雨夜钟声支配地下城。\n规则稳定。'
  });
  assert.equal(operationReconciliations, 1);
  assert.equal(fixture.calls.run, 1);
  assert.equal(fixture.calls.resolve, 2);
  assert.equal(fixture.calls.measure, 2);
  assert.equal(fixture.invocations[0].prompt, 'prompt after ledger proves not started\n');
});

test('dispatch recovery rejects a ledger identity that does not prove a new thread', async (context) => {
  let injected = false;
  const fixture = await createFixture(context, {
    reconcileWorldOperation: async () => ({
      status: 'started',
      threadId: 'preexisting-ledger-thread',
      turnId: 'ledger-world-turn',
      threadMode: 'existing_thread'
    }),
    worldMaybeFault: async (point) => {
      if (!injected && point === 'after_world_dispatch_persisted') {
        injected = true;
        throw Object.assign(new Error(`injected ${point}`), { code: 'INJECTED_WORLD_CRASH' });
      }
    }
  });
  await completeAndSeal(fixture);
  const request = {
    projectId: fixture.projectId,
    operationId: 'world-ledger-thread-must-be-new'
  };
  await assert.rejects(fixture.supervisor.generateWorldOverview(request), {
    code: 'INJECTED_WORLD_CRASH'
  });

  const restarted = createScreenplayPipelineSupervisor(fixture.supervisorOptions);
  await assert.rejects(restarted.generateWorldOverview(request), {
    code: 'WORLD_OVERVIEW_THREAD_NOT_CREATED'
  });
  assert.equal(fixture.calls.run, 0);
});

test('not-started dispatch recovery remeasures the live model contract before any Agent call', async (context) => {
  let injected = false;
  let capabilityReads = 0;
  const fixture = await createFixture(context, {
    resolveWorldModelCapability: async () => {
      capabilityReads += 1;
      return capabilityReads === 1
        ? modelCapability()
        : modelCapability({ contextWindowTokens: 2_048 });
    },
    reconcileWorldOperation: async () => ({ status: 'not_started' }),
    worldMaybeFault: async (point) => {
      if (!injected && point === 'after_world_dispatch_persisted') {
        injected = true;
        throw Object.assign(new Error(`injected ${point}`), { code: 'INJECTED_WORLD_CRASH' });
      }
    }
  });
  await completeAndSeal(fixture);
  const request = { projectId: fixture.projectId, operationId: 'world-stale-dispatch-capability' };
  await assert.rejects(fixture.supervisor.generateWorldOverview(request), {
    code: 'INJECTED_WORLD_CRASH'
  });
  assert.equal(fixture.calls.run, 0);

  const restarted = createScreenplayPipelineSupervisor(fixture.supervisorOptions);
  await assert.rejects(restarted.generateWorldOverview(request), {
    code: 'WORLD_OVERVIEW_CONTEXT_CAPACITY_EXCEEDED'
  });
  assert.equal(capabilityReads, 2);
  assert.equal(fixture.calls.measure, 2);
  assert.equal(fixture.calls.run, 0);
});

test('capacity uses a proven upper bound with an inclusive exact boundary and rejects uncertainty before Agent use', async (context) => {
  const exact = await createFixture(context, {
    resolveWorldModelCapability: async () => modelCapability({ contextWindowTokens: 3_072 }),
    measureWorldInvocation: async ({ model, capabilityFingerprint }) => ({
      model, capabilityFingerprint, certainty: 'upper_bound', inputTokensUpperBound: 2_048
    })
  });
  await completeAndSeal(exact);
  assert.deepEqual(await exact.supervisor.generateWorldOverview({
    projectId: exact.projectId,
    operationId: 'world-capacity-exact-boundary'
  }), {
    genre: '哥特奇幻',
    content: '雨夜钟声支配地下城。\n规则稳定。'
  });

  let overAgentCalls = 0;
  const over = await createFixture(context, {
    resolveWorldModelCapability: async () => modelCapability({ contextWindowTokens: 3_071 }),
    measureWorldInvocation: async ({ model, capabilityFingerprint }) => ({
      model, capabilityFingerprint, certainty: 'upper_bound', inputTokensUpperBound: 2_048
    }),
    runWorldTurn: async () => { overAgentCalls += 1; }
  });
  await completeAndSeal(over);
  await assert.rejects(over.supervisor.generateWorldOverview({
    projectId: over.projectId,
    operationId: 'world-capacity-over-by-one'
  }), { code: 'WORLD_OVERVIEW_CONTEXT_CAPACITY_EXCEEDED' });
  assert.equal(overAgentCalls, 0);

  let uncertainAgentCalls = 0;
  const uncertain = await createFixture(context, {
    measureWorldInvocation: async ({ model, capabilityFingerprint }) => ({
      model, capabilityFingerprint, certainty: 'estimate', inputTokensUpperBound: 100
    }),
    runWorldTurn: async () => { uncertainAgentCalls += 1; }
  });
  await completeAndSeal(uncertain);
  await assert.rejects(uncertain.supervisor.generateWorldOverview({
    projectId: uncertain.projectId,
    operationId: 'world-capacity-uncertain'
  }), { code: 'WORLD_OVERVIEW_CAPACITY_UNCERTAIN' });
  assert.equal(uncertainAgentCalls, 0);
});

test('capacity and capability port failures become explicit fail-closed errors with zero Agent calls', async (context) => {
  let meterAgentCalls = 0;
  const meterFailure = await createFixture(context, {
    measureWorldInvocation: async () => {
      throw Object.assign(new Error('tokenizer unavailable'), { code: 'TOKENIZER_UNAVAILABLE' });
    },
    runWorldTurn: async () => { meterAgentCalls += 1; }
  });
  await completeAndSeal(meterFailure);
  await assert.rejects(meterFailure.supervisor.generateWorldOverview({
    projectId: meterFailure.projectId,
    operationId: 'world-meter-port-failure'
  }), { code: 'WORLD_OVERVIEW_CAPACITY_UNCERTAIN' });
  assert.equal(meterAgentCalls, 0);

  let capabilityAgentCalls = 0;
  const capabilityFailure = await createFixture(context, {
    resolveWorldModelCapability: async () => {
      throw Object.assign(new Error('model list unavailable'), { code: 'MODEL_LIST_UNAVAILABLE' });
    },
    runWorldTurn: async () => { capabilityAgentCalls += 1; }
  });
  await completeAndSeal(capabilityFailure);
  await assert.rejects(capabilityFailure.supervisor.generateWorldOverview({
    projectId: capabilityFailure.projectId,
    operationId: 'world-capability-port-failure'
  }), { code: 'WORLD_OVERVIEW_MODEL_CAPABILITY_UNVERIFIED' });
  assert.equal(capabilityAgentCalls, 0);

  let fabricatedAgentCalls = 0;
  const valid = modelCapability();
  const fabricated = await createFixture(context, {
    resolveWorldModelCapability: async () => ({
      ...valid,
      contextWindowTokens: valid.contextWindowTokens * 100
    }),
    runWorldTurn: async () => { fabricatedAgentCalls += 1; }
  });
  await completeAndSeal(fabricated);
  await assert.rejects(fabricated.supervisor.generateWorldOverview({
    projectId: fabricated.projectId,
    operationId: 'world-fabricated-capability'
  }), { code: 'WORLD_OVERVIEW_MODEL_CAPABILITY_UNVERIFIED' });
  assert.equal(fabricatedAgentCalls, 0);
});

test('strict host validation rejects missing, extra, mistyped, and tool-using Agent results', async (context) => {
  const cases = [
    ['missing', { genre: '奇幻' }, [], 'WORLD_OVERVIEW_AGENT_OUTPUT_INVALID'],
    ['extra', { genre: '奇幻', content: '世界', productionNotes: '越界' }, [],
      'WORLD_OVERVIEW_AGENT_OUTPUT_INVALID'],
    ['mistyped', { genre: ['奇幻'], content: '世界' }, [], 'WORLD_OVERVIEW_AGENT_OUTPUT_INVALID'],
    ['tool', { genre: '奇幻', content: '世界' }, [{ name: 'write_catalog' }],
      'WORLD_OVERVIEW_AGENT_TOOL_CALL_REJECTED']
  ];
  for (const [label, output, toolCalls, code] of cases) {
    await context.test(label, async () => {
      let turns = 0;
      const fixture = await createFixture(context, {
        runWorldTurn: async (invocation) => {
          turns += 1;
          const threadId = `world-${label}-thread-${invocation.attempt}`;
          const turnId = `world-${label}-turn-${invocation.attempt}`;
          await invocation.recordInvocationIdentity({
            threadId, turnId, threadMode: 'new_thread'
          });
          return { status: 'completed', threadId, turnId, output, toolCalls };
        }
      });
      await completeAndSeal(fixture);
      await assert.rejects(fixture.supervisor.generateWorldOverview({
        projectId: fixture.projectId,
        operationId: `world-invalid-${label}`
      }), { code });
      assert.equal(turns, 3);
    });
  }
});

test('blocked, cancelled, and incomplete turns stop without retry or a partial world revision', async (context) => {
  for (const status of ['blocked', 'cancelled', 'incomplete']) {
    await context.test(status, async () => {
      let turns = 0;
      let lateIdentityRegistration = null;
      let firstIdentity = null;
      const fixture = await createFixture(context, {
        runWorldTurn: async (invocation) => {
          turns += 1;
          const threadId = `world-${status}-thread-${invocation.attempt}`;
          const turnId = `world-${status}-turn-${invocation.attempt}`;
          const identity = { threadId, turnId, threadMode: 'new_thread' };
          await invocation.recordInvocationIdentity(identity);
          if (turns === 1) {
            lateIdentityRegistration = invocation.recordInvocationIdentity;
            firstIdentity = identity;
          }
          return {
            status, threadId, turnId,
            output: { genre: '不得提交', content: '不得提交' }, toolCalls: []
          };
        }
      });
      await completeAndSeal(fixture);
      await assert.rejects(fixture.supervisor.generateWorldOverview({
        projectId: fixture.projectId,
        operationId: `world-${status}`
      }), { code: 'WORLD_OVERVIEW_TURN_NOT_COMPLETED' });
      const project = await fixture.workspace.getProject(fixture.projectId);
      const storage = currentScreenplayStoragePaths(projectOwnerPath(project.projectRoot, 'screenplay'));
      assert.deepEqual(await readdir(storage.worldOverviewRevisions), []);
      await assert.rejects(access(storage.worldOverviewCurrent), { code: 'ENOENT' });
      assert.equal(turns, 1);
      await assert.rejects(fixture.supervisor.generateWorldOverview({
        projectId: fixture.projectId,
        operationId: `world-${status}`
      }), { code: 'WORLD_OVERVIEW_TURN_NOT_COMPLETED' });
      assert.equal(turns, 1);
      assert.equal(fixture.calls.reconcile, 0);
      await assert.rejects(lateIdentityRegistration(firstIdentity), {
        code: 'SCREENPLAY_RUN_FENCE_RETIRED'
      });
      await assert.rejects(fixture.supervisor.generateWorldOverview({
        projectId: fixture.projectId,
        operationId: `world-${status}-replacement`
      }), { code: 'WORLD_OVERVIEW_TURN_NOT_COMPLETED' });
      assert.equal(turns, 2);
    });
  }
});

test('inherited Agent response state cannot forge a trusted terminal receipt', async (context) => {
  const fixture = await createFixture(context, {
    runWorldTurn: async (invocation) => {
      const identity = {
        threadId: 'world-inherited-response-thread',
        turnId: 'world-inherited-response-turn',
        threadMode: 'new_thread'
      };
      await invocation.recordInvocationIdentity(identity);
      return Object.create({
        status: 'cancelled',
        threadId: identity.threadId,
        turnId: identity.turnId,
        output: null,
        toolCalls: []
      });
    }
  });
  await completeAndSeal(fixture);
  await assert.rejects(fixture.supervisor.generateWorldOverview({
    projectId: fixture.projectId,
    operationId: 'world-inherited-terminal-response'
  }), { code: 'WORLD_OVERVIEW_AGENT_RESPONSE_INVALID' });

  const project = await fixture.workspace.getProject(fixture.projectId);
  const storage = currentScreenplayStoragePaths(projectOwnerPath(project.projectRoot, 'screenplay'));
  assert.deepEqual(await readdir(storage.worldOverviewTerminals), []);
  await access(storage.worldOverviewTransaction);
});

test('terminal receipt recovery retires the old run fence exactly once after a crash', async (context) => {
  let injected = false;
  let turns = 0;
  let lateIdentityRegistration = null;
  let firstIdentity = null;
  const fixture = await createFixture(context, {
    runWorldTurn: async (invocation) => {
      turns += 1;
      const identity = {
        threadId: `world-terminal-crash-thread-${turns}`,
        turnId: `world-terminal-crash-turn-${turns}`,
        threadMode: 'new_thread'
      };
      await invocation.recordInvocationIdentity(identity);
      if (invocation.operationId === 'world-terminal-crash') {
        lateIdentityRegistration = invocation.recordInvocationIdentity;
        firstIdentity = identity;
        return { status: 'cancelled', ...identity, output: null, toolCalls: [] };
      }
      return {
        status: 'completed',
        ...identity,
        output: { genre: '奇幻', content: '新 operation 正常完成。' },
        toolCalls: []
      };
    },
    worldMaybeFault: async (point) => {
      if (!injected && point === 'after_world_terminal_persisted') {
        injected = true;
        throw Object.assign(new Error(`injected ${point}`), { code: 'INJECTED_WORLD_CRASH' });
      }
    }
  });
  await completeAndSeal(fixture);
  const oldRequest = {
    projectId: fixture.projectId,
    operationId: 'world-terminal-crash'
  };
  await assert.rejects(fixture.supervisor.generateWorldOverview(oldRequest), {
    code: 'INJECTED_WORLD_CRASH'
  });
  assert.equal(turns, 1);
  await assert.rejects(lateIdentityRegistration(firstIdentity), {
    code: 'SCREENPLAY_RUN_FENCE_RETIRED'
  });

  const restarted = createScreenplayPipelineSupervisor(fixture.supervisorOptions);
  await assert.rejects(restarted.generateWorldOverview(oldRequest), {
    code: 'WORLD_OVERVIEW_TURN_NOT_COMPLETED'
  });
  assert.equal(turns, 1);
  assert.equal(fixture.calls.reconcile, 0);
  assert.deepEqual(await restarted.generateWorldOverview({
    projectId: fixture.projectId,
    operationId: 'world-after-terminal-crash'
  }), { genre: '奇幻', content: '新 operation 正常完成。' });
  assert.equal(turns, 2);
});

test('a committed operation rejects another operation without publishing formal assets', async (context) => {
  const fixture = await createFixture(context);
  await completeAndSeal(fixture);
  const project = await fixture.workspace.getProject(fixture.projectId);
  const storage = currentScreenplayStoragePaths(projectOwnerPath(project.projectRoot, 'screenplay'));
  await assert.rejects(access(storage.formalAssets), { code: 'ENOENT' });
  await fixture.supervisor.generateWorldOverview({
    projectId: fixture.projectId,
    operationId: 'world-authoritative-operation'
  });
  await assert.rejects(fixture.supervisor.generateWorldOverview({
    projectId: fixture.projectId,
    operationId: 'world-conflicting-operation'
  }), { code: 'WORLD_OVERVIEW_ALREADY_COMMITTED' });
  assert.equal(fixture.calls.run, 1);

  await assert.rejects(access(storage.formalAssets), { code: 'ENOENT' });
  await assert.rejects(access(storage.visualSpecProgress), { code: 'ENOENT' });
  assert.deepEqual(JSON.parse(await readFile(storage.worldOverview, 'utf8')), {
    genre: '哥特奇幻',
    content: '雨夜钟声支配地下城。\n规则稳定。'
  });
});
