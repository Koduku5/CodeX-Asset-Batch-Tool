import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createManagedCodexThreadStartCoordinator
} from '../src/server/managed-codex-thread-lifecycle.mjs';
import {
  createPromptBranchAppServerRunner
} from '../src/server/prompt-branch-classification/app-server-runner.mjs';

const MANAGED_CWD = 'C:\\Users\\tester\\AppData\\Local\\KA Asset Batch\\KA后台任务-请勿操作';
const PROJECT = Object.freeze({
  projectId: 'project-0001',
  projectName: '测试项目',
  lane: 'generation',
  executionId: 'execution-0001'
});

const PAGE_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    completed: { type: 'boolean' },
    action: { type: 'string' },
    summary: { type: 'string' },
    assignments: { type: 'array' }
  },
  required: ['completed', 'action', 'summary', 'assignments'],
  additionalProperties: false
});

const pageFor = (page, key = `角色:CHAR-${String(page).padStart(3, '0')}`, extra = {}) => Object.freeze({
  page,
  count: 1,
  relativeRequestPath: `cache/request-${page}.json`,
  items: Object.freeze([Object.freeze({
    key,
    productionNotes: '保持角色剪影清晰',
    candidates: Object.freeze([]),
    placeholderPlan: Object.freeze([]),
    ...extra
  })]),
  outputSchema: PAGE_SCHEMA
});

const pageResult = (page) => ({
  completed: true,
  action: 'classify-prompt-branches',
  summary: `完成 ${page.items[0].key}`,
  assignments: [{
    key: page.items[0].key,
    selectedConditionModuleIds: [],
    placeholderValues: []
  }]
});

const referenceResult = () => ({
  completed: true,
  action: 'analyze-prompt-references',
  summary: '参考图分析完成',
  observations: ['主体居中，使用柔和侧光。']
});

const turnShape = (turnId, items, status = 'completed', overrides = {}) => ({
  id: turnId,
  items,
  itemsView: 'full',
  status,
  error: null,
  startedAt: 1,
  completedAt: 2,
  durationMs: 1000,
  ...overrides
});

const finalAgentItem = (id, value) => ({
  type: 'agentMessage',
  id,
  text: JSON.stringify(value),
  phase: 'final_answer',
  memoryCitation: null,
  delivery: null
});

const successScript = (valueForParams) => async ({ params, emit, turnId }) => {
  const item = finalAgentItem(`item-${turnId}`, valueForParams(params));
  await emit({
    method: 'turn/started',
    params: { threadId: params.threadId, turn: turnShape(turnId, [], 'inProgress') }
  });
  await emit({
    method: 'item/started',
    params: { threadId: params.threadId, turnId, item, startedAtMs: 1 }
  });
  await emit({
    method: 'item/completed',
    params: { threadId: params.threadId, turnId, item, completedAtMs: 2 }
  });
  await emit({
    method: 'turn/completed',
    params: {
      threadId: params.threadId,
      turn: turnShape(turnId, [item], 'completed', { outputItemId: item.id })
    }
  });
};

const toolScript = (type = 'commandExecution') => async ({ params, emit, turnId }) => {
  const item = type === 'commandExecution'
    ? {
      type,
      id: `tool-${turnId}`,
      pluginId: null,
      scriptPath: null,
      command: 'Get-ChildItem',
      cwd: MANAGED_CWD,
      processId: null,
      source: 'agent',
      status: 'inProgress',
      commandActions: [],
      aggregatedOutput: null,
      exitCode: null,
      durationMs: null
    }
    : { type, id: `tool-${turnId}` };
  await emit({
    method: 'item/started',
    params: { threadId: params.threadId, turnId, item, startedAtMs: 1 }
  });
};

const createClient = (scripts, events, { interruptError = null, interruptResult = {} } = {}) => {
  let threadNumber = 0;
  let turnNumber = 0;
  const subscriptions = new Set();
  const client = {
    async listThreads(params) {
      events.push(['thread/list', params]);
      return { data: [], nextCursor: null };
    },
    async startThread(params) {
      threadNumber += 1;
      const threadId = `thread-${threadNumber}`;
      events.push(['thread/start', threadId, params]);
      return { thread: { id: threadId } };
    },
    async setThreadName(threadId, name) {
      events.push(['thread/name/set', threadId, name]);
    },
    async archiveThread(threadId) {
      events.push(['thread/archive', threadId]);
    },
    async unarchiveThread(threadId) {
      events.push(['thread/unarchive', threadId]);
    },
    subscribeNotifications(filter, listener) {
      events.push(['subscribe', filter]);
      const subscription = { filter, listener };
      subscriptions.add(subscription);
      let active = true;
      return () => {
        if (!active) return false;
        active = false;
        events.push(['unsubscribe', filter.threadId]);
        return subscriptions.delete(subscription);
      };
    },
    async startTurn(params) {
      turnNumber += 1;
      const turnId = `turn-${turnNumber}`;
      events.push(['turn/start', params.threadId, turnId, params]);
      assert.equal(
        [...subscriptions].some(({ filter }) => filter.threadId === params.threadId),
        true,
        'listener must be registered before turn/start'
      );
      const script = scripts[turnNumber - 1];
      if (!script) throw new Error(`missing fake turn script ${turnNumber}`);
      const emit = async (notification) => {
        events.push(['notification', notification.method, notification.params]);
        for (const { listener } of [...subscriptions]) await listener(notification);
      };
      await script({ params, emit, turnId });
      return { turn: { id: turnId } };
    },
    async interruptTurn(threadId, turnId) {
      events.push(['turn/interrupt', threadId, turnId]);
      if (interruptError) throw interruptError;
      return interruptResult;
    }
  };
  return client;
};

const createLedger = (events, claimId) => ({
  async recordThreadId(value) { events.push(['ledger/thread', claimId, value]); return true; },
  async recordInvocationRegistered(value) { events.push(['ledger/registered', claimId, value]); },
  async recordThreadReconciliation(value) { events.push(['ledger/reconciled', claimId, value]); },
  async isThreadBound(threadId) { events.push(['ledger/is-bound', threadId]); return false; },
  async recordTurnStarted(value) { events.push(['ledger/turn', claimId, value]); },
  async recordTurnStartFailure(value) { events.push(['ledger/turn-failed', claimId, value]); },
  async recordTurnStartUncertain(value) { events.push(['ledger/turn-uncertain', claimId, value]); },
  async recordThreadArchived(value) { events.push(['ledger/archived', claimId, value]); },
  async recordThreadCleanupFailure(value) { events.push(['ledger/cleanup-failed', claimId, value]); }
});

const createSession = ({ pages = [pageFor(1)], references = [], events }) => {
  const savedReferences = new Map();
  return {
    pages,
    pendingPages: pages,
    pendingReferenceAnalyses: references,
    referenceObservationsForPage(page) {
      return [...new Set(page.items.map(({ referenceAnalysisFingerprint }) => (
        referenceAnalysisFingerprint
      )).filter(Boolean))].flatMap((fingerprint) => (
        savedReferences.get(fingerprint)?.observations ?? []
      ));
    },
    async saveReferenceAnalysis(group, value) {
      events.push(['save/reference', group.fingerprint, value]);
      const saved = { fingerprint: group.fingerprint, observations: value.observations };
      savedReferences.set(group.fingerprint, saved);
      return saved;
    },
    validatePageResult(page, value) {
      events.push(['validate/page', page.page, value]);
      assert.equal(value.action, 'classify-prompt-branches');
      return value.assignments;
    },
    async savePageResult(page, assignments) {
      events.push(['save/page', page.page, assignments]);
      return assignments;
    }
  };
};

const createWorkspace = (events, overrides = {}) => ({
  workspaceRoot: MANAGED_CWD,
  async prepare() { events.push(['workspace/prepare']); },
  async captureSourceFingerprint() { throw new Error('unexpected reference fingerprint call'); },
  async copyInput() { throw new Error('unexpected reference copy call'); },
  ...overrides
});

const createHarness = ({
  scripts,
  pages,
  references,
  pinAdapter,
  workspace,
  settlement = null,
  interruptError = null,
  interruptResult = {},
  pageConcurrency = 1,
  attemptTimeoutMs = 120_000
} = {}) => {
  const events = [];
  let admissionCount = 0;
  let claimNumber = 0;
  const client = createClient(
    scripts ?? [successScript(() => pageResult(pages?.[0] ?? pageFor(1)))],
    events,
    { interruptError, interruptResult }
  );
  const runner = createPromptBranchAppServerRunner({
    withClientAdmission: async (operation) => {
      admissionCount += 1;
      events.push(['admission/start']);
      try {
        return await operation(client, { runtimeGeneration: 'a'.repeat(32) });
      } finally {
        events.push(['admission/end']);
      }
    },
    managedCwd: MANAGED_CWD,
    managedWorkspace: workspace ?? createWorkspace(events),
    threadStartCoordinator: createManagedCodexThreadStartCoordinator(),
    pinAdapter: pinAdapter ?? {
      supported: true,
      async setPinned(threadId, pinned) { events.push(['pin', threadId, pinned]); }
    },
    async attemptIdentityFactory(context) {
      claimNumber += 1;
      events.push(['attempt/identity', context]);
      return {
        ...context,
        projectId: PROJECT.projectId,
        lane: PROJECT.lane,
        executionId: PROJECT.executionId,
        claimId: `claim-${claimNumber}`
      };
    },
    async attemptLedgerFactory({ attemptIdentity }) {
      events.push(['attempt/ledger', attemptIdentity.claimId]);
      return createLedger(events, attemptIdentity.claimId);
    },
    async settleAttempt(context) {
      events.push([
        'attempt/settle',
        context.outcome,
        context.threadId,
        context.retryIndex,
        context
      ]);
      if (settlement) return settlement(context);
      return context.outcome === 'completed'
        ? { capacityReleased: true }
        : { businessCommitted: true, capacityReleased: true };
    },
    pageConcurrency,
    attemptTimeoutMs
  });
  const session = createSession({
    pages: pages ?? [pageFor(1)],
    references: references ?? [],
    events
  });
  return {
    events,
    runner,
    session,
    client,
    get admissionCount() { return admissionCount; }
  };
};

test('successful page classification subscribes before turn/start, saves, releases, then archives', async () => {
  const page = pageFor(1);
  const harness = createHarness({
    pages: [page],
    scripts: [successScript(() => pageResult(page))]
  });
  const result = await harness.runner.run({ session: harness.session, project: PROJECT });

  assert.equal(harness.admissionCount, 1);
  assert.equal(result.attemptCount, 1);
  assert.equal(result.toolRetryCount, 0);
  assert.equal(result.failures.length, 0);
  assert.equal(result.completedUnits[0].outputItemId, 'item-turn-1');
  assert.equal(
    harness.events.find(([kind]) => kind === 'attempt/identity')[1].runtimeGeneration,
    'a'.repeat(32)
  );
  const kinds = harness.events.map(([kind]) => kind);
  assert.ok(kinds.indexOf('subscribe') < kinds.indexOf('turn/start'));
  assert.ok(kinds.indexOf('save/page') < kinds.indexOf('attempt/settle'));
  assert.ok(kinds.indexOf('attempt/settle') < kinds.indexOf('thread/archive'));
  const start = harness.events.find(([kind]) => kind === 'turn/start')[3];
  assert.equal(start.input.length, 1);
  assert.match(start.input[0].text, /canonical JSON/u);
  assert.doesNotMatch(start.input[0].text, /request-1\.json/u);
  assert.deepEqual(result.pageResults, [[{
    key: page.items[0].key,
    selectedConditionModuleIds: [],
    placeholderValues: []
  }]]);
});

test('independent page classifications start concurrently instead of waiting for a prior page', async () => {
  const pages = [pageFor(1), pageFor(2)];
  let releaseFirst;
  let firstStarted;
  let secondStarted;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  const firstEntered = new Promise((resolve) => { firstStarted = resolve; });
  const secondEntered = new Promise((resolve) => { secondStarted = resolve; });
  const startOnly = (entered, gate, value) => async ({ params, emit, turnId }) => {
    await emit({
      method: 'turn/started',
      params: { threadId: params.threadId, turn: turnShape(turnId, [], 'inProgress') }
    });
    entered();
    await gate;
    const item = finalAgentItem(`item-${turnId}`, value);
    await emit({ method: 'item/started', params: { threadId: params.threadId, turnId, item } });
    await emit({ method: 'item/completed', params: { threadId: params.threadId, turnId, item } });
    await emit({
      method: 'turn/completed',
      params: { threadId: params.threadId, turn: turnShape(turnId, [item], 'completed') }
    });
  };
  const harness = createHarness({
    pages,
    pageConcurrency: 2,
    scripts: [
      startOnly(firstStarted, firstGate, pageResult(pages[0])),
      startOnly(secondStarted, Promise.resolve(), pageResult(pages[1]))
    ]
  });
  const running = harness.runner.run({ session: harness.session, project: PROJECT });
  await firstEntered;
  const secondBeforeRelease = await Promise.race([
    secondEntered.then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), 100))
  ]);
  releaseFirst();
  await running;
  assert.equal(secondBeforeRelease, true);
});

test('a timed-out page turn interrupts its exact turn instead of remaining in judging state', async () => {
  const page = pageFor(1);
  const hanging = async ({ params, emit, turnId }) => {
    await emit({
      method: 'turn/started',
      params: { threadId: params.threadId, turn: turnShape(turnId, [], 'inProgress') }
    });
  };
  const harness = createHarness({ pages: [page], scripts: [hanging, hanging], attemptTimeoutMs: 1_000 });
  const result = await harness.runner.run({ session: harness.session, project: PROJECT });
  assert.deepEqual(result.failures.map(({ code, retryCount }) => ({ code, retryCount })), [{
    code: 'CODEX_CLASSIFICATION_TURN_TIMEOUT', retryCount: 1
  }]);
  assert.equal(harness.events.filter(([kind]) => kind === 'turn/interrupt').length, 2);
});

test('a proven failed page turn retries once on a fresh thread', async () => {
  const page = pageFor(1);
  const terminalFailure = async ({ params, emit, turnId }) => {
    await emit({
      method: 'turn/started',
      params: { threadId: params.threadId, turn: turnShape(turnId, [], 'inProgress') }
    });
    await emit({
      method: 'turn/completed',
      params: { threadId: params.threadId, turn: turnShape(turnId, [], 'failed') }
    });
  };
  const harness = createHarness({
    pages: [page],
    scripts: [terminalFailure, successScript(() => pageResult(page))]
  });
  const result = await harness.runner.run({ session: harness.session, project: PROJECT });
  assert.equal(result.failures.length, 0);
  assert.equal(result.attemptCount, 2);
  assert.equal(harness.events.filter(([kind]) => kind === 'turn/start').length, 2);
});

test('0.150 turn snapshots may include the inline user input without weakening output item fencing', async () => {
  const page = pageFor(1);
  const script = async ({ params, emit, turnId }) => {
    const userItem = {
      type: 'userMessage',
      id: 'input-item',
      clientId: null,
      content: params.input
    };
    const outputItem = finalAgentItem('output-item', pageResult(page));
    await emit({
      method: 'turn/started',
      params: {
        threadId: params.threadId,
        turn: turnShape(turnId, [userItem], 'inProgress')
      }
    });
    await emit({
      method: 'item/started',
      params: { threadId: params.threadId, turnId, item: outputItem, startedAtMs: 1 }
    });
    await emit({
      method: 'item/completed',
      params: { threadId: params.threadId, turnId, item: outputItem, completedAtMs: 2 }
    });
    await emit({
      method: 'turn/completed',
      params: {
        threadId: params.threadId,
        turn: turnShape(turnId, [userItem, outputItem])
      }
    });
  };
  const harness = createHarness({ pages: [page], scripts: [script] });
  const result = await harness.runner.run({ session: harness.session, project: PROJECT });
  assert.equal(result.pageResults.length, 1);
  assert.equal(harness.events.filter(([kind]) => kind === 'turn/interrupt').length, 0);
});

test('one tool call is interrupted exactly and retried once in a new managed thread', async () => {
  const page = pageFor(1);
  const harness = createHarness({
    pages: [page],
    scripts: [toolScript(), successScript(() => pageResult(page))]
  });
  const result = await harness.runner.run({ session: harness.session, project: PROJECT });

  assert.equal(result.attemptCount, 2);
  assert.equal(result.toolRetryCount, 1);
  assert.deepEqual(
    harness.events.filter(([kind]) => kind === 'thread/start').map(([, id]) => id),
    ['thread-1', 'thread-2']
  );
  assert.deepEqual(
    harness.events.filter(([kind]) => kind === 'turn/interrupt').map((entry) => entry.slice(1)),
    [['thread-1', 'turn-1']]
  );
  assert.deepEqual(
    harness.events.filter(([kind]) => kind === 'thread/archive').map((entry) => entry[1]),
    ['thread-1', 'thread-2']
  );
  assert.equal(harness.events.filter(([kind]) => kind === 'save/page').length, 1);
});

test('a second tool violation closes only that asset and later assets continue without rerunning successes', async () => {
  const pages = [pageFor(1), pageFor(2)];
  const harness = createHarness({
    pages,
    scripts: [
      toolScript(),
      toolScript('mcpToolCall'),
      successScript(() => pageResult(pages[1]))
    ]
  });
  const result = await harness.runner.run({ session: harness.session, project: PROJECT });
  assert.equal(result.attemptCount, 3);
  assert.equal(result.toolRetryCount, 1);
  assert.deepEqual(result.failures, [{
    version: 1,
    kind: 'page',
    key: pages[0].items[0].key,
    outcome: 'classification_failed',
    code: 'CODEX_CLASSIFICATION_TOOL_VIOLATION',
    message: '分类 Agent 尝试调用禁止的 mcpToolCall',
    retryCount: 1
  }]);
  assert.equal(result.pageResults.length, 1);
  assert.equal(result.completedUnits[0].key, pages[1].items[0].key);
  assert.deepEqual(
    harness.events.filter(([kind]) => kind === 'attempt/settle').map((entry) => entry[1]),
    ['classification_failed', 'classification_failed', 'completed']
  );
  assert.deepEqual(
    harness.events.filter(([kind]) => kind === 'save/page').map((entry) => entry[1]),
    [2]
  );
  assert.equal(harness.events.filter(([kind]) => kind === 'thread/start').length, 3);
});

test('wrong thread notifications are ignored while a wrong turn on the managed thread is blocked', async (t) => {
  await t.test('wrong thread is ignored', async () => {
    const page = pageFor(1);
    const script = async (context) => {
      const wrong = finalAgentItem('wrong-item', pageResult(page));
      await context.emit({
        method: 'item/started',
        params: { threadId: 'thread-external', turnId: context.turnId, item: wrong, startedAtMs: 1 }
      });
      await successScript(() => pageResult(page))(context);
    };
    const harness = createHarness({ pages: [page], scripts: [script] });
    await harness.runner.run({ session: harness.session, project: PROJECT });
    assert.equal(harness.events.filter(([kind]) => kind === 'turn/interrupt').length, 0);
  });

  await t.test('wrong turn on the same thread fails closed', async () => {
    const script = async ({ params, emit }) => {
      const item = finalAgentItem('foreign-item', { completed: true });
      await emit({
        method: 'item/started',
        params: { threadId: params.threadId, turnId: 'turn-foreign', item, startedAtMs: 1 }
      });
    };
    const harness = createHarness({ scripts: [script] });
    await assert.rejects(
      harness.runner.run({ session: harness.session, project: PROJECT }),
      ({ code }) => code === 'CODEX_CLASSIFICATION_EVENT_IDENTITY_CONFLICT'
    );
    assert.deepEqual(
      harness.events.find(([kind]) => kind === 'turn/interrupt').slice(1),
      ['thread-1', 'turn-1']
    );
  });
});

test('a delta for an unbound itemId is blocked instead of being accepted as output', async () => {
  const script = async ({ params, emit, turnId }) => {
    const reasoning = { type: 'reasoning', id: 'reason-1', summary: [], content: [] };
    await emit({
      method: 'item/started',
      params: { threadId: params.threadId, turnId, item: reasoning, startedAtMs: 1 }
    });
    await emit({
      method: 'item/reasoning/textDelta',
      params: {
        threadId: params.threadId,
        turnId,
        itemId: 'reason-2',
        delta: 'unbound',
        contentIndex: 0
      }
    });
  };
  const harness = createHarness({ scripts: [script] });
  await assert.rejects(
    harness.runner.run({ session: harness.session, project: PROJECT }),
    ({ code }) => code === 'CODEX_CLASSIFICATION_EVENT_IDENTITY_CONFLICT'
  );
  assert.equal(harness.events.filter(([kind]) => kind === 'turn/interrupt').length, 1);
});

test('top-level and embedded turn/item identities must agree exactly', async (t) => {
  await t.test('turnId conflict', async () => {
    const harness = createHarness({
      scripts: [async ({ params, emit, turnId }) => {
        await emit({
          method: 'turn/started',
          params: {
            threadId: params.threadId,
            turnId: 'turn-conflict',
            turn: turnShape(turnId, [], 'inProgress')
          }
        });
      }]
    });
    await assert.rejects(
      harness.runner.run({ session: harness.session, project: PROJECT }),
      ({ code }) => code === 'CODEX_CLASSIFICATION_EVENT_IDENTITY_CONFLICT'
    );
    assert.equal(harness.events.filter(([kind]) => kind === 'turn/interrupt').length, 1);
  });

  await t.test('itemId conflict', async () => {
    const harness = createHarness({
      scripts: [async ({ params, emit, turnId }) => {
        const item = finalAgentItem('item-embedded', pageResult(pageFor(1)));
        await emit({
          method: 'turn/started',
          params: { threadId: params.threadId, turn: turnShape(turnId, [], 'inProgress') }
        });
        await emit({
          method: 'item/started',
          params: {
            threadId: params.threadId,
            turnId,
            itemId: 'item-top-level',
            item,
            startedAtMs: 1
          }
        });
      }]
    });
    await assert.rejects(
      harness.runner.run({ session: harness.session, project: PROJECT }),
      ({ code }) => code === 'CODEX_CLASSIFICATION_EVENT_IDENTITY_CONFLICT'
    );
    assert.equal(harness.events.filter(([kind]) => kind === 'turn/interrupt').length, 1);
  });
});

test('turn snapshot loading states, completed started-items, and known item methods are enforced', async (t) => {
  await t.test('omitted itemsView uses the 0.150 schema default of full', async () => {
    const page = pageFor(1);
    const withoutItemsView = (turn) => {
      const { itemsView, ...snapshot } = turn;
      return snapshot;
    };
    const harness = createHarness({
      pages: [page],
      scripts: [async ({ params, emit, turnId }) => {
        const item = finalAgentItem('item-default-full', pageResult(page));
        await emit({
          method: 'turn/started',
          params: {
            threadId: params.threadId,
            turn: withoutItemsView(turnShape(turnId, [], 'inProgress'))
          }
        });
        await emit({
          method: 'item/started',
          params: { threadId: params.threadId, turnId, item, startedAtMs: 1 }
        });
        await emit({
          method: 'item/completed',
          params: { threadId: params.threadId, turnId, item, completedAtMs: 2 }
        });
        await emit({
          method: 'turn/completed',
          params: {
            threadId: params.threadId,
            turn: withoutItemsView(turnShape(turnId, [item]))
          }
        });
      }]
    });

    const result = await harness.runner.run({ session: harness.session, project: PROJECT });
    assert.equal(result.pageResults.length, 1);
    assert.equal(harness.events.filter(([kind]) => kind === 'turn/interrupt').length, 0);
  });

  await t.test('live notLoaded start defers exact input binding to the full terminal snapshot', async () => {
    const page = pageFor(1);
    const harness = createHarness({
      pages: [page],
      scripts: [async ({ params, emit, turnId }) => {
        const inputItem = {
          type: 'userMessage',
          id: 'input-live-shape',
          clientId: null,
          content: params.input
        };
        const outputItem = finalAgentItem('output-live-shape', pageResult(page));
        await emit({
          method: 'turn/started',
          params: {
            threadId: params.threadId,
            turn: turnShape(turnId, [], 'inProgress', { itemsView: 'notLoaded' })
          }
        });
        await emit({
          method: 'item/started',
          params: { threadId: params.threadId, turnId, item: outputItem, startedAtMs: 1 }
        });
        await emit({
          method: 'item/completed',
          params: { threadId: params.threadId, turnId, item: outputItem, completedAtMs: 2 }
        });
        await emit({
          method: 'turn/completed',
          params: {
            threadId: params.threadId,
            turn: turnShape(turnId, [inputItem, outputItem])
          }
        });
      }]
    });

    const result = await harness.runner.run({ session: harness.session, project: PROJECT });
    assert.equal(result.pageResults.length, 1);
    assert.equal(harness.events.filter(([kind]) => kind === 'turn/interrupt').length, 0);
  });

  await t.test('live userMessage item lifecycle is fenced as input evidence, not output', async () => {
    const page = pageFor(1);
    const harness = createHarness({
      pages: [page],
      scripts: [async ({ params, emit, turnId }) => {
        const inputItem = {
          type: 'userMessage',
          id: 'input-live-lifecycle',
          clientId: null,
          content: params.input
        };
        const outputItem = finalAgentItem('output-live-lifecycle', pageResult(page));
        await emit({
          method: 'turn/started',
          params: {
            threadId: params.threadId,
            turn: turnShape(turnId, [], 'inProgress', { itemsView: 'notLoaded' })
          }
        });
        await emit({
          method: 'item/started',
          params: { threadId: params.threadId, turnId, item: inputItem, startedAtMs: 1 }
        });
        await emit({
          method: 'item/completed',
          params: { threadId: params.threadId, turnId, item: inputItem, completedAtMs: 1 }
        });
        await emit({
          method: 'item/started',
          params: { threadId: params.threadId, turnId, item: outputItem, startedAtMs: 2 }
        });
        await emit({
          method: 'item/completed',
          params: { threadId: params.threadId, turnId, item: outputItem, completedAtMs: 3 }
        });
        await emit({
          method: 'turn/completed',
          params: {
            threadId: params.threadId,
            turn: turnShape(turnId, [inputItem, outputItem])
          }
        });
      }]
    });

    const result = await harness.runner.run({ session: harness.session, project: PROJECT });
    assert.equal(result.pageResults.length, 1);
    assert.equal(result.completedUnits[0].outputItemId, 'output-live-lifecycle');
    assert.equal(harness.events.filter(([kind]) => kind === 'turn/interrupt').length, 0);
  });

  await t.test('live summary terminal binds exact output lifecycle without persisted item aliases', async () => {
    const page = pageFor(1);
    const harness = createHarness({
      pages: [page],
      scripts: [async ({ params, emit, turnId }) => {
        const inputItem = {
          type: 'userMessage',
          id: 'input-live-summary',
          clientId: null,
          content: params.input
        };
        const outputItem = finalAgentItem('output-live-summary', pageResult(page));
        await emit({
          method: 'turn/started',
          params: {
            threadId: params.threadId,
            turn: turnShape(turnId, [], 'inProgress', { itemsView: 'notLoaded' })
          }
        });
        for (const item of [inputItem, outputItem]) {
          await emit({
            method: 'item/started',
            params: { threadId: params.threadId, turnId, item, startedAtMs: 1 }
          });
          await emit({
            method: 'item/completed',
            params: { threadId: params.threadId, turnId, item, completedAtMs: 2 }
          });
        }
        await emit({
          method: 'turn/completed',
          params: {
            threadId: params.threadId,
            turn: turnShape(turnId, [outputItem], 'completed', { itemsView: 'summary' })
          }
        });
      }]
    });

    const result = await harness.runner.run({ session: harness.session, project: PROJECT });
    assert.equal(result.pageResults.length, 1);
    assert.equal(result.completedUnits[0].outputItemId, 'output-live-summary');
    assert.equal(harness.events.filter(([kind]) => kind === 'turn/interrupt').length, 0);
  });

  await t.test('summary terminal must contain the exact final output lifecycle item', async () => {
    const page = pageFor(1);
    const harness = createHarness({
      pages: [page],
      scripts: [async ({ params, emit, turnId }) => {
        const inputItem = {
          type: 'userMessage',
          id: 'input-summary-missing-final',
          clientId: null,
          content: params.input
        };
        const outputItem = finalAgentItem('output-summary-missing-final', pageResult(page));
        for (const notification of [
          {
            method: 'turn/started',
            params: {
              threadId: params.threadId,
              turn: turnShape(turnId, [], 'inProgress', { itemsView: 'notLoaded' })
            }
          },
          {
            method: 'item/started',
            params: { threadId: params.threadId, turnId, item: inputItem, startedAtMs: 1 }
          },
          {
            method: 'item/completed',
            params: { threadId: params.threadId, turnId, item: inputItem, completedAtMs: 1 }
          },
          {
            method: 'item/started',
            params: { threadId: params.threadId, turnId, item: outputItem, startedAtMs: 2 }
          },
          {
            method: 'item/completed',
            params: { threadId: params.threadId, turnId, item: outputItem, completedAtMs: 3 }
          },
          {
            method: 'turn/completed',
            params: {
              threadId: params.threadId,
              turn: turnShape(turnId, [], 'completed', { itemsView: 'summary' })
            }
          }
        ]) await emit(notification);
      }]
    });

    await assert.rejects(
      harness.runner.run({ session: harness.session, project: PROJECT }),
      ({ code }) => code === 'CODEX_CLASSIFICATION_EVENT_IDENTITY_CONFLICT'
    );
    assert.equal(harness.events.filter(([kind]) => kind === 'turn/interrupt').length, 0);
  });

  await t.test('userMessage item lifecycle content must match the exact managed request', async () => {
    const harness = createHarness({
      scripts: [async ({ params, emit, turnId }) => {
        const inputItem = {
          type: 'userMessage',
          id: 'input-live-lifecycle-mismatch',
          clientId: null,
          content: [{ type: 'text', text: 'different input', text_elements: [] }]
        };
        await emit({
          method: 'turn/started',
          params: {
            threadId: params.threadId,
            turn: turnShape(turnId, [], 'inProgress', { itemsView: 'notLoaded' })
          }
        });
        await emit({
          method: 'item/started',
          params: { threadId: params.threadId, turnId, item: inputItem, startedAtMs: 1 }
        });
      }]
    });

    await assert.rejects(
      harness.runner.run({ session: harness.session, project: PROJECT }),
      ({ code }) => code === 'CODEX_CLASSIFICATION_INPUT_EVIDENCE_MISMATCH'
    );
    assert.equal(harness.events.filter(([kind]) => kind === 'turn/interrupt').length, 1);
  });

  await t.test('deferred terminal input must still match the exact managed request', async () => {
    const page = pageFor(1);
    const harness = createHarness({
      pages: [page],
      scripts: [async ({ params, emit, turnId }) => {
        const mismatchedInput = {
          type: 'userMessage',
          id: 'input-live-mismatch',
          clientId: null,
          content: [{ type: 'text', text: 'different input', text_elements: [] }]
        };
        const outputItem = finalAgentItem('output-live-mismatch', pageResult(page));
        await emit({
          method: 'turn/started',
          params: {
            threadId: params.threadId,
            turn: turnShape(turnId, [], 'inProgress', { itemsView: 'notLoaded' })
          }
        });
        await emit({
          method: 'item/started',
          params: { threadId: params.threadId, turnId, item: outputItem, startedAtMs: 1 }
        });
        await emit({
          method: 'item/completed',
          params: { threadId: params.threadId, turnId, item: outputItem, completedAtMs: 2 }
        });
        await emit({
          method: 'turn/completed',
          params: {
            threadId: params.threadId,
            turn: turnShape(turnId, [mismatchedInput, outputItem])
          }
        });
      }]
    });

    await assert.rejects(
      harness.runner.run({ session: harness.session, project: PROJECT }),
      ({ code }) => code === 'CODEX_CLASSIFICATION_INPUT_EVIDENCE_MISMATCH'
    );
    assert.equal(harness.events.filter(([kind]) => kind === 'turn/interrupt').length, 0);
  });

  await t.test('notLoaded start must have an empty item list', async () => {
    const harness = createHarness({
      scripts: [async ({ params, emit, turnId }) => {
        const inputItem = {
          type: 'userMessage',
          id: 'input-invalid-not-loaded',
          clientId: null,
          content: params.input
        };
        await emit({
          method: 'turn/started',
          params: {
            threadId: params.threadId,
            turn: turnShape(turnId, [inputItem], 'inProgress', { itemsView: 'notLoaded' })
          }
        });
      }]
    });

    await assert.rejects(
      harness.runner.run({ session: harness.session, project: PROJECT }),
      ({ code }) => code === 'CODEX_CLASSIFICATION_TURN_ITEMS_NOT_FULL'
    );
  });

  await t.test('itemsView must be full', async () => {
    const harness = createHarness({
      scripts: [async ({ params, emit, turnId }) => {
        await emit({
          method: 'turn/started',
          params: {
            threadId: params.threadId,
            turn: turnShape(turnId, [], 'inProgress', { itemsView: 'summary' })
          }
        });
      }]
    });
    await assert.rejects(
      harness.runner.run({ session: harness.session, project: PROJECT }),
      ({ code }) => code === 'CODEX_CLASSIFICATION_TURN_ITEMS_NOT_FULL'
    );
  });

  await t.test('terminal itemsView notLoaded is rejected without interrupting an already completed turn', async () => {
    const page = pageFor(1);
    const harness = createHarness({
      pages: [page],
      scripts: [async ({ params, emit, turnId }) => {
        const outputItem = finalAgentItem('output-terminal-not-loaded', pageResult(page));
        await emit({
          method: 'turn/started',
          params: {
            threadId: params.threadId,
            turn: turnShape(turnId, [], 'inProgress', { itemsView: 'notLoaded' })
          }
        });
        await emit({
          method: 'item/started',
          params: { threadId: params.threadId, turnId, item: outputItem, startedAtMs: 1 }
        });
        await emit({
          method: 'item/completed',
          params: { threadId: params.threadId, turnId, item: outputItem, completedAtMs: 2 }
        });
        await emit({
          method: 'turn/completed',
          params: {
            threadId: params.threadId,
            turn: turnShape(turnId, [], 'completed', { itemsView: 'notLoaded' })
          }
        });
      }]
    });

    await assert.rejects(
      harness.runner.run({ session: harness.session, project: PROJECT }),
      ({ code }) => code === 'CODEX_CLASSIFICATION_TURN_ITEMS_NOT_FULL'
    );
    assert.equal(harness.events.filter(([kind]) => kind === 'turn/interrupt').length, 0);
  });

  await t.test('every started item must complete', async () => {
    const page = pageFor(1);
    const harness = createHarness({
      pages: [page],
      scripts: [async ({ params, emit, turnId }) => {
        const reasoning = { type: 'reasoning', id: 'reason-open', summary: [], content: [] };
        const output = finalAgentItem('final-complete', pageResult(page));
        await emit({
          method: 'turn/started',
          params: { threadId: params.threadId, turn: turnShape(turnId, [], 'inProgress') }
        });
        await emit({
          method: 'item/started',
          params: { threadId: params.threadId, turnId, item: reasoning, startedAtMs: 1 }
        });
        await emit({
          method: 'item/started',
          params: { threadId: params.threadId, turnId, item: output, startedAtMs: 1 }
        });
        await emit({
          method: 'item/completed',
          params: { threadId: params.threadId, turnId, item: output, completedAtMs: 2 }
        });
        await emit({
          method: 'turn/completed',
          params: { threadId: params.threadId, turn: turnShape(turnId, [output]) }
        });
      }]
    });
    await assert.rejects(
      harness.runner.run({ session: harness.session, project: PROJECT }),
      ({ code }) => code === 'CODEX_CLASSIFICATION_EVENT_IDENTITY_CONFLICT'
    );
  });

  await t.test('unknown item-bound notification fails closed', async () => {
    const harness = createHarness({
      scripts: [async ({ params, emit, turnId }) => {
        await emit({
          method: 'turn/started',
          params: { threadId: params.threadId, turn: turnShape(turnId, [], 'inProgress') }
        });
        await emit({
          method: 'item/agentMessage/unknownBinding',
          params: {
            threadId: params.threadId,
            turnId,
            itemId: 'unknown-bound-item'
          }
        });
      }]
    });
    await assert.rejects(
      harness.runner.run({ session: harness.session, project: PROJECT }),
      ({ code }) => code === 'CODEX_CLASSIFICATION_EVENT_IDENTITY_CONFLICT'
    );
  });
});

test('a reported userMessage snapshot is bound to the exact warning-prefixed input', async () => {
  const harness = createHarness({
    scripts: [async ({ params, emit, turnId }) => {
      const mismatchedInput = {
        type: 'userMessage',
        id: 'input-mismatch',
        clientId: null,
        content: [{ type: 'text', text: 'different input', text_elements: [] }]
      };
      await emit({
        method: 'turn/started',
        params: {
          threadId: params.threadId,
          turn: turnShape(turnId, [mismatchedInput], 'inProgress')
        }
      });
    }]
  });
  await assert.rejects(
    harness.runner.run({ session: harness.session, project: PROJECT }),
    ({ code }) => code === 'CODEX_CLASSIFICATION_INPUT_EVIDENCE_MISMATCH'
  );
  assert.equal(harness.events.filter(([kind]) => kind === 'turn/interrupt').length, 1);
});

test('an unrequested hookPrompt makes the actual classification input unprovable', async () => {
  const harness = createHarness({
    scripts: [async ({ params, emit, turnId }) => {
      const hookPrompt = {
        type: 'hookPrompt',
        id: 'unexpected-hook',
        content: [{ type: 'text', text: 'hidden override', text_elements: [] }]
      };
      await emit({
        method: 'turn/started',
        params: {
          threadId: params.threadId,
          turn: turnShape(turnId, [hookPrompt], 'inProgress')
        }
      });
    }]
  });
  await assert.rejects(
    harness.runner.run({ session: harness.session, project: PROJECT }),
    ({ code }) => code === 'CODEX_CLASSIFICATION_INPUT_EVIDENCE_MISMATCH'
  );
  assert.equal(harness.events.filter(([kind]) => kind === 'turn/interrupt').length, 1);
});

test('invalid or ambiguous final JSON is a structural failure and never opens a retry thread', async (t) => {
  await t.test('invalid JSON', async () => {
    const harness = createHarness({
      scripts: [async (context) => {
        const item = finalAgentItem('invalid-json', { completed: true });
        item.text = '{not-json';
        await context.emit({
          method: 'turn/started',
          params: {
            threadId: context.params.threadId,
            turn: turnShape(context.turnId, [], 'inProgress')
          }
        });
        await context.emit({
          method: 'item/started',
          params: {
            threadId: context.params.threadId,
            turnId: context.turnId,
            item,
            startedAtMs: 1
          }
        });
        await context.emit({
          method: 'item/completed',
          params: {
            threadId: context.params.threadId,
            turnId: context.turnId,
            item,
            completedAtMs: 2
          }
        });
        await context.emit({
          method: 'turn/completed',
          params: {
            threadId: context.params.threadId,
            turn: turnShape(context.turnId, [item])
          }
        });
      }]
    });
    await assert.rejects(
      harness.runner.run({ session: harness.session, project: PROJECT }),
      ({ code }) => code === 'CODEX_CLASSIFICATION_FINAL_JSON_INVALID'
    );
    assert.equal(harness.events.filter(([kind]) => kind === 'thread/start').length, 1);
  });

  await t.test('two explicit final messages', async () => {
    const page = pageFor(1);
    const script = async ({ params, emit, turnId }) => {
      const items = [
        finalAgentItem('final-1', pageResult(page)),
        finalAgentItem('final-2', pageResult(page))
      ];
      await emit({
        method: 'turn/started',
        params: { threadId: params.threadId, turn: turnShape(turnId, [], 'inProgress') }
      });
      for (const item of items) {
        await emit({
          method: 'item/started',
          params: { threadId: params.threadId, turnId, item, startedAtMs: 1 }
        });
        await emit({
          method: 'item/completed',
          params: { threadId: params.threadId, turnId, item, completedAtMs: 2 }
        });
      }
      await emit({
        method: 'turn/completed',
        params: { threadId: params.threadId, turn: turnShape(turnId, items) }
      });
    };
    const harness = createHarness({ pages: [page], scripts: [script] });
    await assert.rejects(
      harness.runner.run({ session: harness.session, project: PROJECT }),
      ({ code }) => code === 'CODEX_CLASSIFICATION_FINAL_MESSAGE_AMBIGUOUS'
    );
    assert.equal(harness.events.filter(([kind]) => kind === 'thread/start').length, 1);
  });

  await t.test('one explicit and one legacy final are still ambiguous', async () => {
    const page = pageFor(1);
    const explicit = finalAgentItem('final-explicit', pageResult(page));
    const legacy = finalAgentItem('final-legacy', pageResult(page));
    delete legacy.phase;
    const items = [explicit, legacy];
    const harness = createHarness({
      pages: [page],
      scripts: [async ({ params, emit, turnId }) => {
        await emit({
          method: 'turn/started',
          params: { threadId: params.threadId, turn: turnShape(turnId, [], 'inProgress') }
        });
        for (const item of items) {
          await emit({
            method: 'item/started',
            params: { threadId: params.threadId, turnId, item, startedAtMs: 1 }
          });
          await emit({
            method: 'item/completed',
            params: { threadId: params.threadId, turnId, item, completedAtMs: 2 }
          });
        }
        await emit({
          method: 'turn/completed',
          params: { threadId: params.threadId, turn: turnShape(turnId, items) }
        });
      }]
    });
    await assert.rejects(
      harness.runner.run({ session: harness.session, project: PROJECT }),
      ({ code, details }) => code === 'CODEX_CLASSIFICATION_FINAL_MESSAGE_AMBIGUOUS'
        && details.explicitFinalCount === 1 && details.legacyFinalCount === 1
    );
  });
});

test('the unique final outputItemId is returned and a conflicting declared output is blocked', async () => {
  const page = pageFor(1);
  const capturedSettlements = [];
  const successHarness = createHarness({
    pages: [page],
    scripts: [successScript(() => pageResult(page))],
    settlement: async (context) => {
      capturedSettlements.push(context);
      return context.outcome === 'completed'
        ? { capacityReleased: true }
        : { businessCommitted: true, capacityReleased: true };
    }
  });
  const success = await successHarness.runner.run({
    session: successHarness.session,
    project: PROJECT
  });
  assert.equal(success.completedUnits[0].outputItemId, 'item-turn-1');
  assert.equal(capturedSettlements[0].evidence.outputItemId, 'item-turn-1');

  const conflictHarness = createHarness({
    pages: [page],
    scripts: [async ({ params, emit, turnId }) => {
      const item = finalAgentItem('actual-output', pageResult(page));
      await emit({
        method: 'turn/started',
        params: { threadId: params.threadId, turn: turnShape(turnId, [], 'inProgress') }
      });
      await emit({
        method: 'item/started',
        params: { threadId: params.threadId, turnId, item, startedAtMs: 1 }
      });
      await emit({
        method: 'item/completed',
        params: { threadId: params.threadId, turnId, item, completedAtMs: 2 }
      });
      await emit({
        method: 'turn/completed',
        params: {
          threadId: params.threadId,
          turn: turnShape(turnId, [item], 'completed', { outputItemId: 'other-output' })
        }
      });
    }]
  });
  await assert.rejects(
    conflictHarness.runner.run({ session: conflictHarness.session, project: PROJECT }),
    ({ code }) => code === 'CODEX_CLASSIFICATION_EVENT_IDENTITY_CONFLICT'
  );
});

test('a saved result without explicit capacity-release proof is not archived or rewritten as failure', async () => {
  const page = pageFor(1);
  const harness = createHarness({
    pages: [page],
    scripts: [successScript(() => pageResult(page))],
    settlement: async () => ({ capacityReleased: false })
  });
  await assert.rejects(
    harness.runner.run({ session: harness.session, project: PROJECT }),
    ({ code }) => code === 'CODEX_CLASSIFICATION_SETTLEMENT_PROOF_REQUIRED'
  );
  assert.equal(harness.events.filter(([kind]) => kind === 'save/page').length, 1);
  assert.equal(harness.events.filter(([kind]) => kind === 'attempt/settle').length, 1);
  assert.equal(harness.events.filter(([kind]) => kind === 'thread/archive').length, 0);
});

test('inline JSON larger than 1 MiB is rejected before workspace or App Server RPC', async () => {
  const page = pageFor(1, '角色:CHAR-LARGE', { productionNotes: 'x'.repeat(1024 * 1024 + 1) });
  const harness = createHarness({ pages: [page], scripts: [] });
  await assert.rejects(
    harness.runner.run({ session: harness.session, project: PROJECT }),
    ({ code }) => code === 'CODEX_CLASSIFICATION_INLINE_INPUT_TOO_LARGE'
  );
  assert.equal(harness.admissionCount, 0);
  assert.equal(harness.events.length, 0);
});

test('the final warning-prefixed prompt length is preflighted before identity, workspace, or admission', async () => {
  const page = pageFor(1, '角色:CHAR-FINAL-LARGE', { productionNotes: 'x'.repeat(999_900) });
  const harness = createHarness({ pages: [page], scripts: [] });
  await assert.rejects(
    harness.runner.run({ session: harness.session, project: PROJECT }),
    ({ code }) => code === 'CODEX_CLASSIFICATION_INLINE_INPUT_TOO_LARGE'
  );
  assert.equal(harness.admissionCount, 0);
  assert.equal(harness.events.length, 0);
});

test('a signal aborted before run creates no identity, admission, workspace, or thread', async () => {
  const controller = new AbortController();
  controller.abort(new Error('cancel before classification'));
  const harness = createHarness({ scripts: [] });
  await assert.rejects(
    harness.runner.run({
      session: harness.session,
      project: PROJECT,
      signal: controller.signal
    }),
    ({ code }) => code === 'CODEX_CLASSIFICATION_ABORTED'
  );
  assert.equal(harness.admissionCount, 0);
  assert.equal(harness.events.length, 0);
});

test('unsupported pinning skips the absent RPC and still completes classification', async () => {
  let pinCalls = 0;
  const harness = createHarness({
    pinAdapter: {
      supported: false,
      async setPinned() { pinCalls += 1; throw new Error('must not run'); }
    }
  });
  const result = await harness.runner.run({ session: harness.session, project: PROJECT });
  assert.equal(result.failures.length, 0);
  assert.equal(result.completedUnits.length, 1);
  assert.equal(harness.admissionCount, 1);
  assert.equal(pinCalls, 0);
  assert.equal(harness.events.some(([kind]) => kind === 'thread/start'), true);
  assert.equal(harness.events.some(([kind]) => kind === 'save/page'), true);
  assert.equal(harness.events.some(([kind]) => kind === 'thread/archive'), true);
});

test('a failing supported pin RPC is diagnostic-only and classification still completes', async () => {
  let pinCalls = 0;
  const progress = [];
  const harness = createHarness({
    pinAdapter: {
      supported: true,
      async setPinned() {
        pinCalls += 1;
        throw Object.assign(new Error('desktop pin RPC unavailable'), {
          code: 'APP_SERVER_METHOD_NOT_FOUND'
        });
      }
    }
  });
  const result = await harness.runner.run({
    session: harness.session,
    project: PROJECT,
    onProgress: (entry) => { progress.push(entry); }
  });
  assert.equal(result.failures.length, 0);
  assert.equal(result.completedUnits.length, 1);
  assert.equal(pinCalls, 2);
  assert.equal(harness.events.some(([kind]) => kind === 'save/page'), true);
  assert.equal(harness.events.some(([kind]) => kind === 'thread/archive'), true);
  assert.deepEqual(
    progress.filter(({ phase }) => phase === 'thread_pin_warning').map(({ warnings }) => (
      warnings.map(({ stage, code }) => [stage, code])
    )),
    [[
      ['pin_thread', 'APP_SERVER_METHOD_NOT_FOUND'],
      ['unpin', 'APP_SERVER_METHOD_NOT_FOUND']
    ]]
  );
});

test('an uncertain turn/start outcome is never retried on a new thread', async () => {
  const uncertain = Object.assign(new Error('turn/start response lost'), {
    code: 'APP_SERVER_REQUEST_TIMEOUT',
    method: 'turn/start',
    requestId: 41,
    runtimeGeneration: 'a'.repeat(32),
    connectionEpoch: 7,
    outcomeUnknown: true
  });
  const harness = createHarness({
    scripts: [async () => { throw uncertain; }, successScript(() => pageResult(pageFor(1)))]
  });
  await assert.rejects(
    harness.runner.run({ session: harness.session, project: PROJECT }),
    ({ code, outcomeUnknown }) => (
      code === 'CODEX_MANAGED_TURN_START_FAILED' && outcomeUnknown === true
    )
  );
  assert.equal(harness.events.filter(([kind]) => kind === 'thread/start').length, 1);
  assert.equal(harness.events.filter(([kind]) => kind === 'attempt/settle').length, 0);
  assert.equal(harness.events.filter(([kind]) => kind === 'thread/archive').length, 0);
});

test('interrupt failure retains the observer, claim, and thread for protected recovery', async () => {
  const interruptError = Object.assign(new Error('interrupt response lost'), {
    code: 'APP_SERVER_REQUEST_TIMEOUT',
    method: 'turn/interrupt',
    outcomeUnknown: true
  });
  const harness = createHarness({
    scripts: [toolScript()],
    interruptError
  });
  let caught;
  try {
    await harness.runner.run({ session: harness.session, project: PROJECT });
  } catch (error) {
    caught = error;
  }
  assert.equal(caught?.code, 'CODEX_CLASSIFICATION_INTERRUPT_UNCERTAIN');
  assert.equal(caught?.protectedRecovery, true);
  assert.equal(caught?.threadId, 'thread-1');
  assert.equal(caught?.turnId, 'turn-1');
  assert.equal(typeof caught?.disposeTurnObservers, 'function');
  assert.equal(harness.events.filter(([kind]) => kind === 'attempt/settle').length, 0);
  assert.equal(harness.events.filter(([kind]) => kind === 'unsubscribe').length, 0);
  assert.equal(harness.events.filter(([kind]) => kind === 'thread/archive').length, 0);
  assert.deepEqual(
    harness.events.filter(([kind]) => kind === 'pin').map((entry) => entry.slice(1)),
    [['thread-1', true]]
  );
});

test('a proven turn/start rejection settles and releases its created claim', async () => {
  const rejection = Object.assign(new Error('request rejected'), {
    code: 'APP_SERVER_REQUEST_REJECTED',
    method: 'turn/start',
    requestId: 9,
    outcomeUnknown: false
  });
  const harness = createHarness({
    scripts: [async () => { throw rejection; }]
  });
  await assert.rejects(
    harness.runner.run({ session: harness.session, project: PROJECT }),
    ({ code, outcomeUnknown }) => code === 'CODEX_MANAGED_TURN_START_REJECTED'
      && outcomeUnknown === false
  );
  assert.deepEqual(
    harness.events.filter(([kind]) => kind === 'attempt/settle').map((entry) => entry[1]),
    ['classification_failed']
  );
  assert.equal(harness.events.filter(([kind]) => kind === 'thread/start').length, 1);
});

test('progress callback failures or unresolved promises never strand the active claim', async (t) => {
  await t.test('throwing callback', async () => {
    const harness = createHarness();
    const result = await harness.runner.run({
      session: harness.session,
      project: PROJECT,
      onProgress() { throw new Error('diagnostic callback failed'); }
    });
    assert.equal(result.pageResults.length, 1);
    assert.equal(harness.events.filter(([kind]) => kind === 'attempt/settle').length, 1);
  });

  await t.test('never-resolving callback', async () => {
    const harness = createHarness();
    const result = await harness.runner.run({
      session: harness.session,
      project: PROJECT,
      onProgress: () => new Promise(() => {})
    });
    assert.equal(result.pageResults.length, 1);
    assert.equal(harness.events.filter(([kind]) => kind === 'attempt/settle').length, 1);
  });
});

test('two assets use two independent thread/turn identities under one client admission', async () => {
  const pages = [pageFor(1), pageFor(2)];
  const harness = createHarness({
    pages,
    scripts: pages.map((page) => successScript(() => pageResult(page)))
  });
  const result = await harness.runner.run({ session: harness.session, project: PROJECT });

  assert.equal(harness.admissionCount, 1);
  assert.equal(result.attemptCount, 2);
  assert.deepEqual(
    harness.events.filter(([kind]) => kind === 'thread/start').map((entry) => entry[1]),
    ['thread-1', 'thread-2']
  );
  assert.deepEqual(
    harness.events.filter(([kind]) => kind === 'turn/start').map((entry) => [entry[1], entry[2]]),
    [['thread-1', 'turn-1'], ['thread-2', 'turn-2']]
  );
  for (const page of pages) {
    const saveIndex = harness.events.findIndex(([kind, number]) => kind === 'save/page' && number === page.page);
    const archiveIndex = harness.events.findIndex(([kind, threadId]) => (
      kind === 'thread/archive' && threadId === `thread-${page.page}`
    ));
    assert.ok(saveIndex >= 0 && saveIndex < archiveIndex);
  }
});

test('one reference SHA group is copied into A1 managedCwd and sent as localImage once', async () => {
  const sha256 = 'b'.repeat(64);
  const sourcePath = 'D:\\business-project\\references\\style.png';
  const stagedPath = `${MANAGED_CWD}\\projects\\project-0001\\generation\\execution-0001\\claim-1\\inputs\\reference-0001.png`;
  const group = Object.freeze({
    fingerprint: 'c'.repeat(64),
    referenceSha256: Object.freeze([sha256]),
    localImagePaths: Object.freeze([sourcePath])
  });
  const events = [];
  const workspace = createWorkspace(events, {
    async captureSourceFingerprint(path) {
      events.push(['workspace/fingerprint', path]);
      return {
        version: 1,
        sha256,
        byteLength: 123,
        mtimeNs: '1',
        ctimeNs: '1',
        device: '1',
        inode: '1'
      };
    },
    async copyInput(input) {
      events.push(['workspace/copy', input]);
      return {
        inputPath: stagedPath,
        receipt: {
          version: 1,
          projectId: input.projectId,
          lane: input.lane,
          executionId: input.executionId,
          claimId: input.claimId,
          inputId: input.inputId,
          inputRole: input.inputRole,
          sourceFingerprint: input.expectedSourceFingerprint,
          destination: {
            relativePath: `inputs/${input.inputId}.${input.fileExtension}`,
            sha256,
            byteLength: 123
          }
        }
      };
    }
  });
  const harness = createHarness({
    pages: [],
    references: [group],
    workspace,
    scripts: [successScript(() => referenceResult())]
  });
  // The workspace mock has its own event array; use the runner event stream for
  // protocol assertions and the workspace stream for copy assertions.
  const result = await harness.runner.run({ session: harness.session, project: PROJECT });
  assert.equal(result.referenceResults.length, 1);
  const turn = harness.events.find(([kind]) => kind === 'turn/start')[3];
  assert.deepEqual(turn.input.at(-1), { type: 'localImage', path: stagedPath });
  assert.equal(events.filter(([kind]) => kind === 'workspace/copy').length, 1);
  assert.ok(
    harness.events.findIndex(([kind]) => kind === 'save/reference')
      < harness.events.findIndex(([kind]) => kind === 'thread/archive')
  );
});

test('page input is frozen only after its exact reference observations are saved', async () => {
  const sha256 = 'b'.repeat(64);
  const fingerprint = 'c'.repeat(64);
  const sourcePath = 'D:\\business-project\\references\\style.png';
  const stagedPath = `${MANAGED_CWD}\\projects\\project-0001\\generation\\execution-0001\\claim-1\\inputs\\reference-0001.png`;
  const group = Object.freeze({
    fingerprint,
    referenceSha256: Object.freeze([sha256]),
    localImagePaths: Object.freeze([sourcePath])
  });
  const page = pageFor(1, undefined, { referenceAnalysisFingerprint: fingerprint });
  const workspaceEvents = [];
  const workspace = createWorkspace(workspaceEvents, {
    async captureSourceFingerprint(path) {
      workspaceEvents.push(['workspace/fingerprint', path]);
      return {
        version: 1,
        sha256,
        byteLength: 123,
        mtimeNs: '1',
        ctimeNs: '1',
        device: '1',
        inode: '1'
      };
    },
    async copyInput(input) {
      workspaceEvents.push(['workspace/copy', input]);
      return {
        inputPath: stagedPath,
        receipt: {
          version: 1,
          projectId: input.projectId,
          lane: input.lane,
          executionId: input.executionId,
          claimId: input.claimId,
          inputId: input.inputId,
          inputRole: input.inputRole,
          sourceFingerprint: input.expectedSourceFingerprint,
          destination: {
            relativePath: `inputs/${input.inputId}.${input.fileExtension}`,
            sha256,
            byteLength: 123
          }
        }
      };
    }
  });
  const harness = createHarness({
    pages: [page],
    references: [group],
    workspace,
    scripts: [
      successScript(() => referenceResult()),
      successScript(() => pageResult(page))
    ]
  });
  const result = await harness.runner.run({ session: harness.session, project: PROJECT });
  assert.equal(result.referenceResults.length, 1);
  assert.equal(result.pageResults.length, 1);
  const pageTurn = harness.events.filter(([kind]) => kind === 'turn/start')[1][3];
  assert.match(pageTurn.input[0].text, /主体居中，使用柔和侧光/u);
  assert.ok(
    harness.events.findIndex(([kind]) => kind === 'save/reference')
      < harness.events.findIndex(([kind, context]) => (
        kind === 'attempt/identity' && context.unitKind === 'page'
      ))
  );
});

test('a failed reference unit blocks only dependent pages without opening another turn', async () => {
  const fingerprint = 'c'.repeat(64);
  const group = Object.freeze({
    fingerprint,
    referenceSha256: Object.freeze(['b'.repeat(64)]),
    localImagePaths: Object.freeze(['D:\\business-project\\references\\style.png'])
  });
  const page = pageFor(1, undefined, { referenceAnalysisFingerprint: fingerprint });
  const workspace = createWorkspace([], {
    async captureSourceFingerprint() {
      return {
        version: 1,
        sha256: 'b'.repeat(64),
        byteLength: 123,
        mtimeNs: '1',
        ctimeNs: '1',
        device: '1',
        inode: '1'
      };
    },
    async copyInput(input) {
      const inputPath = `${MANAGED_CWD}\\projects\\project-0001\\generation\\execution-0001\\${input.claimId}\\inputs\\reference-0001.png`;
      return {
        inputPath,
        receipt: {
          version: 1,
          projectId: input.projectId,
          lane: input.lane,
          executionId: input.executionId,
          claimId: input.claimId,
          inputId: input.inputId,
          inputRole: input.inputRole,
          sourceFingerprint: input.expectedSourceFingerprint,
          destination: {
            relativePath: `inputs/${input.inputId}.${input.fileExtension}`,
            sha256: 'b'.repeat(64),
            byteLength: 123
          }
        }
      };
    }
  });
  const harness = createHarness({
    pages: [page],
    references: [group],
    workspace,
    scripts: [toolScript(), toolScript('mcpToolCall')]
  });
  const result = await harness.runner.run({ session: harness.session, project: PROJECT });
  assert.equal(result.attemptCount, 2);
  assert.equal(result.pageResults.length, 0);
  assert.deepEqual(result.failures.map(({ kind, key, code }) => ({ kind, key, code })), [
    { kind: 'reference', key: fingerprint, code: 'CODEX_CLASSIFICATION_TOOL_VIOLATION' },
    { kind: 'page', key: page.items[0].key, code: 'CODEX_CLASSIFICATION_REFERENCE_REQUIRED' }
  ]);
  assert.equal(harness.events.filter(([kind]) => kind === 'turn/start').length, 2);
});

test('a session with no pending Agent work succeeds without pinning or App Server admission', async () => {
  const harness = createHarness({
    pages: [],
    references: [],
    scripts: [],
    pinAdapter: { supported: false }
  });
  const result = await harness.runner.run({ session: harness.session, project: PROJECT });
  assert.deepEqual(result, {
    referenceResults: [],
    pageResults: [],
    completedUnits: [],
    failures: [],
    attemptCount: 0,
    toolRetryCount: 0
  });
  assert.equal(harness.admissionCount, 0);
  assert.equal(harness.events.length, 0);
});
