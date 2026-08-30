import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createScreenplayPipelineSupervisor } from '../src/server/screenplay-pipeline-supervisor.mjs';
import { FormalAssetCatalog } from '../src/server/formal-asset-catalog.mjs';
import { createSoftwareWorkspace } from '../src/server/software-workspace.mjs';
import {
  currentScreenplayStoragePaths,
  projectOwnerPath
} from '../engine/scripts/lib/project-storage-layout.mjs';

const SCREENPLAY = [
  '第一集 完整世界',
  '第1场 钟楼',
  '林舟在雨夜登上钟楼。',
  '第二集 回声',
  '第2场 地下城',
  '地下城只在午夜回应钟声。'
].join('\n');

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
      candidates: []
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
        threadId: 'world-thread-1', turnId: 'world-turn-1'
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
  await fixture.supervisor.sealReview({
    projectId: fixture.projectId,
    sourceRevision: review.draft.reference,
    operationId: 'seal-world'
  });
};

test('world overview stays behind the formal identity seal and binds the complete screenplay once', async (context) => {
  const fixture = await createFixture(context);
  await assert.rejects(
    fixture.supervisor.generateWorldOverview({
      projectId: fixture.projectId,
      operationId: 'world-before-seal'
    }),
    { code: 'WORLD_OVERVIEW_IDENTITY_NOT_SEALED' }
  );
  assert.deepEqual(fixture.calls, { resolve: 0, measure: 0, run: 0, reconcile: 0 });

  await completeAndSeal(fixture);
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
  assert.equal(invocation.prompt, [
    '你是剧本题材与世界观分析 Agent。只依据下面完整规范化剧本，在一次 turn 中返回题材 genre 与大致世界观 content。',
    '禁止省略、摘要输入、抽样、截断、分块或请求后续 turn；不得生成制作说明、资产目录或其他字段。',
    '<normalized-screenplay>',
    SCREENPLAY,
    '</normalized-screenplay>'
  ].join('\n'));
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
    outputSchema: invocation.outputSchema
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
      await invocation.recordInvocationIdentity({
        threadId: 'world-prototype-thread', turnId: 'world-prototype-turn'
      });
      return {
        status: 'completed',
        threadId: 'world-prototype-thread',
        turnId: 'world-prototype-turn',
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
        threadId: 'world-tamper-thread', turnId: 'world-tamper-turn'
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
  const fixture = await createFixture(context, {
    reconcileWorldTurn: async (request) => {
      assert.equal(request.operationId, 'world-reconcile-exact-turn');
      assert.equal(request.threadId, 'world-thread-1');
      assert.equal(request.turnId, 'world-turn-1');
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
  await completeAndSeal(fixture);
  const request = {
    projectId: fixture.projectId,
    operationId: 'world-reconcile-exact-turn'
  };
  await assert.rejects(fixture.supervisor.generateWorldOverview(request), {
    code: 'INJECTED_WORLD_CRASH'
  });

  const restarted = createScreenplayPipelineSupervisor(fixture.supervisorOptions);
  const recovered = await restarted.generateWorldOverview(request);

  assert.deepEqual(recovered, {
    genre: '哥特奇幻',
    content: '由同一 turn 对账恢复。'
  });
  assert.equal(fixture.calls.run, 1);
  assert.equal(fixture.calls.reconcile, 1);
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

  const restarted = createScreenplayPipelineSupervisor(fixture.supervisorOptions);
  assert.deepEqual(await restarted.generateWorldOverview(request), {
    genre: '哥特奇幻', content: '雨夜钟声支配地下城。\n规则稳定。'
  });
  assert.equal(operationReconciliations, 1);
  assert.equal(fixture.calls.run, 1);
});

test('not-started dispatch recovery revalidates the live model contract before any Agent call', async (context) => {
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
    code: 'WORLD_OVERVIEW_MODEL_CAPABILITY_CHANGED'
  });
  assert.equal(capabilityReads, 2);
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
      const fixture = await createFixture(context, {
        runWorldTurn: async (invocation) => {
          const threadId = `world-${label}-thread`;
          const turnId = `world-${label}-turn`;
          await invocation.recordInvocationIdentity({ threadId, turnId });
          return { status: 'completed', threadId, turnId, output, toolCalls };
        }
      });
      await completeAndSeal(fixture);
      await assert.rejects(fixture.supervisor.generateWorldOverview({
        projectId: fixture.projectId,
        operationId: `world-invalid-${label}`
      }), { code });
    });
  }
});

test('blocked, cancelled, and incomplete turns are rejected without a partial world revision', async (context) => {
  for (const status of ['blocked', 'cancelled', 'incomplete']) {
    await context.test(status, async () => {
      const fixture = await createFixture(context, {
        runWorldTurn: async (invocation) => {
          const threadId = `world-${status}-thread`;
          const turnId = `world-${status}-turn`;
          await invocation.recordInvocationIdentity({ threadId, turnId });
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
    });
  }
});

test('a committed operation rejects another operation and creates neither production notes nor catalog publication', async (context) => {
  const fixture = await createFixture(context);
  await completeAndSeal(fixture);
  await fixture.supervisor.generateWorldOverview({
    projectId: fixture.projectId,
    operationId: 'world-authoritative-operation'
  });
  await assert.rejects(fixture.supervisor.generateWorldOverview({
    projectId: fixture.projectId,
    operationId: 'world-conflicting-operation'
  }), { code: 'WORLD_OVERVIEW_ALREADY_COMMITTED' });
  assert.equal(fixture.calls.run, 1);

  const project = await fixture.workspace.getProject(fixture.projectId);
  const storage = currentScreenplayStoragePaths(projectOwnerPath(project.projectRoot, 'screenplay'));
  assert.equal(await new FormalAssetCatalog(storage.formalAssetCatalog).readCurrent(), null);
  await assert.rejects(access(storage.visualSpecProgress), { code: 'ENOENT' });
  assert.deepEqual(JSON.parse(await readFile(storage.worldOverview, 'utf8')), {
    genre: '哥特奇幻',
    content: '雨夜钟声支配地下城。\n规则稳定。'
  });
});
