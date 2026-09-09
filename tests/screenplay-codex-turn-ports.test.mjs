import assert from 'node:assert/strict';
import test from 'node:test';
import { createScreenplayCodexTurnPorts } from '../src/server/screenplay-codex-turn-ports.mjs';
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const schema = { type: 'object', properties: { body: { type: 'string' } }, required: ['body'], additionalProperties: false };
const invocation = { projectId: 'project', prompt: 'editable instructions', input: { original: '原文' }, outputSchema: schema };
const setup = (options = {}) => {
  const events = [], turns = new Map(); let count = 0;
  const client = {
    startThread: async () => { const id = `thread-${++count}`; events.push(['start', id]); return { thread: { id } }; },
    startTurn: async ({ threadId }) => { const turn = { id: `${threadId}-turn`, status: 'inProgress', items: [] }; turns.set(threadId, turn); return { turn: structuredClone(turn) }; },
    readThread: async id => ({ thread: { id, turns: turns.has(id) ? [structuredClone(turns.get(id))] : [] } }),
    interruptTurn: async (threadId, turnId) => { events.push(['interrupt', threadId, turnId]); turns.get(threadId).status = 'interrupted'; },
    subscribeNotifications: () => () => {}, ...options.client
  };
  const ports = createScreenplayCodexTurnPorts({ workingDirectory: process.cwd(), withAppServerClient: op => op(client), ...options.ports });
  return { ports, client, events, turns };
};

test('a frozen matching configuration reaches App Server even if live settings change between tasks', async () => {
  const f = setup({ ports: { readRuntimeConfig: async () => ({ model: 'later-model', reasoningEffort: 'high' }) } });
  let startedModel, startedEffort;
  const originalStart = f.client.startThread;
  f.client.startThread = async options => { startedModel = options.model; return originalStart(options); };
  f.client.startTurn = async options => {
    startedEffort = options.effort;
    const turn = { id: 'frozen-turn', status: 'completed', items: [{ type: 'agentMessage', text: '{"body":"ok"}' }] };
    f.turns.set(options.threadId, turn); return { turn };
  };
  await f.ports.runMergeTurn({ prompt: 'rules', outputSchema: schema,
    runtimeConfig: { model: 'gpt-6-astra', reasoningEffort: 'low' } });
  assert.equal(startedModel, 'gpt-6-astra'); assert.equal(startedEffort, 'low');
});
test('a turn deadline proves interruption and releases its configured slot', async () => {
  const f = setup({ ports: { turnTimeoutMs: 1000, maximumConcurrentTurns: 1 } });
  await assert.rejects(f.ports.runProductionNoteTurn(invocation), e => e.code === 'SCREENPLAY_AGENT_TURN_TIMEOUT' && e.outcomeUnknown === false && e.turnId === 'thread-1-turn');
  assert.deepEqual(f.events.filter(e => e[0] === 'interrupt'), [['interrupt', 'thread-1', 'thread-1-turn']]);
  f.client.startTurn = async ({ threadId }) => { const turn = { id: `${threadId}-turn`, status: 'completed', items: [{ type: 'agentMessage', text: '{"body":"ok"}' }] }; f.turns.set(threadId, turn); return { turn }; };
  assert.equal((await f.ports.runProductionNoteTurn(invocation)).output.body, 'ok');
});
test('one cancellation waits for dispatched identity and interrupts that exact turn once', async () => {
  const started = deferred(), release = deferred(); const f = setup(); const startTurn = f.client.startTurn;
  f.client.startTurn = async args => { const value = await startTurn(args); started.resolve(); await release.promise; return value; };
  const run = f.ports.runProductionNoteTurn(invocation); const rejected = assert.rejects(run, { code: 'SCREENPLAY_RUN_CANCELLED' });
  await started.promise; const cancel = f.ports.interruptProjectTurns({ projectId: 'project' }); release.resolve();
  assert.deepEqual(await cancel, [{ status: 'terminal_reconciled', threadId: 'thread-1', turnId: 'thread-1-turn', turnStatus: 'interrupted' }]);
  await rejected; assert.equal(f.events.filter(e => e[0] === 'interrupt').length, 1);
});
test('cancellation before configuration resolves prevents all remote dispatch', async () => {
  const config = deferred(); const f = setup({ ports: { readRuntimeConfig: () => config.promise } });
  const rejected = assert.rejects(f.ports.runProductionNoteTurn(invocation), { code: 'SCREENPLAY_RUN_CANCELLED' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(await f.ports.interruptProjectTurns({ projectId: 'project' }), [{ status: 'dispatch_prevented', threadId: null, turnId: null }]);
  config.resolve({}); await rejected; assert.equal(f.events.length, 0);
});

test('cancellation after a durable dispatch intent still proves a turn was never sent', async () => {
  const f = setup(); let starts = 0;
  f.client.startTurn = async () => { starts++; throw new Error('must not dispatch'); };
  await assert.rejects(f.ports.runMergeTurn(invocation, { projectId: 'project',
    recordDispatchIntent: async () => {
      await f.ports.interruptProjectTurns({ projectId: 'project' });
    }
  }), { code: 'SCREENPLAY_RUN_CANCELLED', outcomeUnknown: false });
  assert.equal(starts, 0);
});
test('restart cancellation reads completed exact receipts without interrupting them again', async () => {
  const f = setup(); f.turns.set('old', { id: 'old-turn', status: 'completed', items: [] });
  const result = await f.ports.interruptProjectTurns({ projectId: 'project', retiredCalls: [{ turns: [{ threadId: 'old', turnId: 'old-turn' }] }] });
  assert.equal(result[0].turnStatus, 'completed'); assert.deepEqual(f.events, []);
  assert.equal((await f.ports.reconcileProductionNoteTurn({ threadId: 'old', turnId: 'old-turn' })).status, 'outcome_unknown');
  f.turns.get('old').items = [{ type: 'agentMessage', text: '{"productionNotes":"蓝色衬衫，简洁利落的校园服装设计。"}' }];
  const recovered = await f.ports.reconcileProductionNoteTurn({ threadId: 'old', turnId: 'old-turn' });
  assert.equal(recovered.turnStatus, 'completed');
  assert.equal(recovered.output.productionNotes, '蓝色衬衫，简洁利落的校园服装设计。');
});
test('invalid completed JSON retains a settled exact identity', async () => {
  const f = setup(); f.client.startTurn = async ({ threadId }) => { const turn = { id: 'bad-json', status: 'completed', items: [{ type: 'agentMessage', text: 'invalid' }] }; f.turns.set(threadId, turn); return { turn }; };
  await assert.rejects(f.ports.runProductionNoteTurn(invocation), e => e.code === 'CODEX_AGENT_OUTPUT_INVALID' && e.turnId === 'bad-json' && e.outcomeUnknown === false);
  assert.equal(f.events.filter(e => e[0] === 'interrupt').length, 0);
});
test('identity persistence failure must prove termination before becoming retryable', async () => {
  for (const disconnected of [false, true]) {
    const f = setup();
    await assert.rejects(f.ports.runProductionNoteTurn({ ...invocation, recordInvocationIdentity: () => {
      if (disconnected) f.client.readThread = async () => { throw new Error('connection lost'); }; throw new Error('disk failed');
    } }), e => e.message === 'disk failed' && e.threadId === 'thread-1' && e.turnId === 'thread-1-turn' && e.outcomeUnknown === disconnected);
  }
});
test('a lost turn-start reply reconciles the sole real turn instead of inventing its identity', async () => {
  const f = setup(); const start = f.client.startTurn; f.client.startTurn = async args => { await start(args); throw new Error('reply lost'); };
  await assert.rejects(f.ports.runProductionNoteTurn(invocation), e => e.message === 'reply lost' && e.outcomeUnknown === false && e.turnId === 'thread-1-turn');
  assert.equal(f.events.filter(e => e[0] === 'interrupt').length, 1);
});
test('an unobserved dispatched turn is outcome-unknown and cannot be retried blindly', async () => {
  const f = setup({ client: { startTurn: async () => { throw new Error('reply lost'); } } });
  await assert.rejects(f.ports.runProductionNoteTurn(invocation), e => e.outcomeUnknown === true && e.threadId === 'thread-1' && !e.turnId);
});
test('a confirmed rejected turn-start request stays a known failure', async () => {
  const f = setup({ client: { startTurn: async () => { throw Object.assign(new Error('request rejected'), {
    code: 'APP_SERVER_RPC_ERROR', outcomeUnknown: false
  }); } } });
  await assert.rejects(f.ports.runProductionNoteTurn(invocation), e => e.code === 'APP_SERVER_RPC_ERROR' && e.outcomeUnknown === false);
  assert.equal(f.events.filter(e => e[0] === 'interrupt').length, 0);
});
test('world output preserves tool activity for supervisor contract validation', async () => {
  const f = setup(); f.client.startTurn = async ({ threadId }) => { const turn = { id: 'world-turn', status: 'completed', items: [
    { type: 'commandExecution', command: 'unexpected' }, { type: 'agentMessage', text: '{"body":"现代都市"}' }
  ] }; f.turns.set(threadId, turn); return { turn }; };
  const identities = []; const result = await f.ports.runWorldTurn({ ...invocation, taskData: {}, recordInvocationIdentity: id => identities.push(id) });
  assert.equal(result.toolCalls.length, 1); assert.equal(identities[0].threadMode, 'new_thread');
});

test('live matching waits for completion when an active thread temporarily reads as interrupted', async () => {
  let reads = 0;
  const f = setup({ client: { readThread: async id => {
    reads++;
    return { thread: { id, status: { type: reads === 1 ? 'active' : 'idle' }, turns: [{ id: `${id}-turn`,
      status: reads === 1 ? 'interrupted' : 'completed', items: reads === 1 ? [] : [{ type: 'agentMessage', text: '{"body":"ok"}' }] }] } };
  } } });
  const result = await f.ports.runMergeTurn({ prompt: 'rules', outputSchema: schema });
  assert.deepEqual(result, { body: 'ok' });
  assert.equal(f.events.filter(event => event[0] === 'start').length, 1);
});

test('an active completed projection waits for the original answer beyond six reads', async () => {
  for (const projectedStatus of ['active', 'idle']) {
  let reads = 0;
  const f = setup({ client: { readThread: async id => {
    const ready = ++reads > 7;
    return { thread: { id, status: { type: ready ? 'idle' : projectedStatus }, turns: [{
      id: `${id}-turn`, status: 'completed',
      items: ready ? [{ type: 'agentMessage', text: '{"body":"original answer"}' }] : []
    }] } };
  } } });
  assert.deepEqual(await f.ports.runMergeTurn({ prompt: 'rules', outputSchema: schema }), { body: 'original answer' });
  assert.equal(reads, 8);
  assert.equal(f.events.filter(event => event[0] === 'start').length, 1);
  assert.equal(f.events.filter(event => event[0] === 'interrupt').length, 0);
  }
});

test('a live turn survives an unflushed App Server session file without a replacement dispatch', async () => {
  let reads = 0;
  const f = setup({ client: { readThread: async id => {
    if (++reads <= 7) throw Object.assign(new Error('failed to read thread: thread-store internal error: failed to read session metadata C:/sessions/rollout.jsonl: rollout at C:/sessions/rollout.jsonl is empty'), { code: 'APP_SERVER_RPC_ERROR' });
    return { thread: { id, status: { type: 'idle' }, turns: [{ id: `${id}-turn`, status: 'completed',
      items: [{ type: 'agentMessage', text: '{"body":"original answer"}' }] }] } };
  } } });
  assert.deepEqual(await f.ports.runMergeTurn({ prompt: 'rules', outputSchema: schema }), { body: 'original answer' });
  assert.equal(reads, 8);
  assert.deepEqual(f.events, [['start', 'thread-1']]);
});

test('cancel sends the exact interrupt even before session metadata is flushed', async () => {
  let interrupted = false;
  const f = setup({ client: {
    readThread: async id => {
      if (!interrupted) throw Object.assign(new Error('failed to read session metadata: rollout at C:/sessions/run.jsonl is empty'), { code: 'APP_SERVER_RPC_ERROR' });
      return { thread: { id, status: { type: 'idle' }, turns: [{ id: 'original-turn', status: 'interrupted', items: [] }] } };
    },
    interruptTurn: async (threadId, turnId) => {
      assert.equal(threadId, 'original-thread'); assert.equal(turnId, 'original-turn'); interrupted = true;
    }
  } });
  const result = await f.ports.interruptProjectTurns({ projectId: 'project', retiredCalls: [{
    turns: [{ threadId: 'original-thread', turnId: 'original-turn' }]
  }] });
  assert.equal(interrupted, true);
  assert.equal(result[0].status, 'terminal_reconciled');
  assert.equal(result[0].turnStatus, 'interrupted');
});

test('completion notification does not turn a stale snapshot into a missing-answer failure', async () => {
  for (const initial of [{ thread: 'active', turn: 'inProgress' }, { thread: 'idle', turn: 'completed' }]) {
  let notify, reads = 0;
  const f = setup({ client: {
    subscribeNotifications: (_filter, listener) => { notify = listener; return () => {}; },
    readThread: async id => {
      reads++;
      if (reads === 1) notify({ method: 'turn/completed', params: { threadId: id,
        turn: { id: `${id}-turn`, status: 'completed', items: [] } } });
      return { thread: { id, status: { type: reads === 1 ? initial.thread : 'idle' }, turns: [{
        id: `${id}-turn`, status: reads === 1 ? initial.turn : 'completed',
        items: reads === 1 ? [] : [{ type: 'agentMessage', text: '{"body":"original answer"}' }]
      }] } };
    }
  } });
  assert.deepEqual(await f.ports.runMergeTurn({ prompt: 'rules', outputSchema: schema }), { body: 'original answer' });
  assert.equal(f.events.filter(event => event[0] === 'start').length, 1);
  assert.equal(f.events.filter(event => event[0] === 'interrupt').length, 0);
  }
});

test('restart recovery keeps an active interrupted projection unknown without replacing its turn', async () => {
  const f = setup({ client: { readThread: async id => ({ thread: { id, status: { type: 'active' },
    turns: [{ id: 'original-turn', status: 'interrupted', items: [] }] } }) } });
  await assert.rejects(f.ports.reconcileMergeTurn({ threadId: 'original-thread', turnId: 'original-turn', outputSchema: schema }),
    { outcomeUnknown: true, threadId: 'original-thread', turnId: 'original-turn' });
  assert.deepEqual(f.events, []);
});

test('production-note recovery retains an active interrupted original turn as unknown', async () => {
  const f = setup({ client: { readThread: async id => ({ thread: { id, status: { type: 'active' },
    turns: [{ id: 'original-turn', status: 'interrupted', items: [] }] } }) } });
  assert.deepEqual(await f.ports.reconcileProductionNoteTurn({ threadId: 'original-thread', turnId: 'original-turn' }),
    { status: 'outcome_unknown', threadId: 'original-thread', turnId: 'original-turn' });
  assert.deepEqual(f.events, []);
});

test('matching transmits overlapping source text once while every evidence excerpt remains reconstructable', async () => {
  const prefix = '这是同一场次中的上下文。'.repeat(16);
  const distinction = '林烟雨不是眼前这个人。';
  const suffix = '她披着蓝色外套，另一人穿着黑色外套。'.repeat(16);
  const left = prefix + distinction, right = distinction + suffix;
  const original = { candidates: [{ candidateId: 'candidate-a', evidenceIds: ['left', 'right'] }],
    texts: { left, right }, evidence: {
      left: { sourceFingerprint: 'source', episodeIndex: 1, sceneIndex: 1, textId: 'left',
        sourceSpan: { startByte: 0, endByte: Buffer.byteLength(left) } },
      right: { sourceFingerprint: 'source', episodeIndex: 1, sceneIndex: 1, textId: 'right',
        sourceSpan: { startByte: Buffer.byteLength(prefix), endByte: Buffer.byteLength(prefix + right) } }
    } };
  // Use a long shared passage so fragment references cost less than duplication.
  original.texts.left = prefix + distinction + suffix;
  original.evidence.left.sourceSpan.endByte = Buffer.byteLength(original.texts.left);
  const saved = structuredClone(original);
  let transmitted;
  const f = setup({ ports: { readRuntimeConfig: async () => ({ model: 'gpt-6-astra', reasoningEffort: 'low' }) } });
  f.client.startTurn = async args => {
    assert.equal(args.effort, 'low');
    transmitted = JSON.parse(args.input[0].text.split('\n').at(-1));
    const turn = { id: 'answer', status: 'completed', items: [{ type: 'agentMessage', text: '{"body":"ok"}' }] };
    f.turns.set(args.threadId, turn); return { turn };
  };
  await f.ports.runMergeTurn({ prompt: 'rules', outputSchema: schema, ...original });
  const reconstruct = text => typeof text === 'string' ? text : text.map(part => typeof part === 'string' ? transmitted.sourceFragments[part] : part.text).join('');
  const quotes = transmitted.candidates[0].evidenceIds.map(id => reconstruct(transmitted.texts[transmitted.evidence[id].textId]));
  assert.deepEqual(quotes, [original.texts.left, original.texts.right]);
  assert.deepEqual(original, saved);
  assert.equal(Object.values(transmitted.sourceFragments).join(''), distinction + suffix);
  assert.equal(Object.values(transmitted.texts).filter(value => typeof value === 'string').length, 0);
  assert.ok(Buffer.byteLength(JSON.stringify(transmitted)) < Buffer.byteLength(JSON.stringify(original)));
});

test('matching refuses contradictory excerpts at one source location before dispatch', async () => {
  const f = setup();
  await assert.rejects(f.ports.runMergeTurn({ prompt: 'rules', outputSchema: schema,
    candidates: [], texts: { a: '她是老师。', b: '她是学生。' }, evidence: {
      a: { textId: 'a', sourceFingerprint: 'same-source', episodeIndex: 1, sceneIndex: 1,
        sourceSpan: { startByte: 0, endByte: 15 } },
      b: { textId: 'b', sourceFingerprint: 'same-source', episodeIndex: 1, sceneIndex: 1,
        sourceSpan: { startByte: 0, endByte: 15 } }
    } }), { code: 'MATCHING_SOURCE_CONFLICT', outcomeUnknown: false });
  assert.equal(f.events.length, 0);
});

test('matching keeps equal byte positions in different scenes or source versions separate', async () => {
  for (const different of [{ sourceFingerprint: 'other-source' }, { sceneIndex: 2 }, { episodeIndex: 2 }]) {
    const f = setup(); let transmitted;
    f.client.startTurn = async args => {
      transmitted = JSON.parse(args.input[0].text.split('\n').at(-1));
      const turn = { id: 'answer', status: 'completed', items: [{ type: 'agentMessage', text: '{"body":"ok"}' }] };
      f.turns.set(args.threadId, turn); return { turn };
    };
    await f.ports.runMergeTurn({ prompt: 'rules', outputSchema: schema,
      candidates: [], texts: { a: '她是老师。', b: '她是学生。' }, evidence: {
        a: { textId: 'a', sourceFingerprint: 'source', episodeIndex: 1, sceneIndex: 1,
          sourceSpan: { startByte: 0, endByte: 15 } },
        b: { textId: 'b', sourceFingerprint: 'source', episodeIndex: 1, sceneIndex: 1, ...different,
          sourceSpan: { startByte: 0, endByte: 15 } }
      } });
    assert.deepEqual(Object.values(transmitted.texts), ['她是老师。', '她是学生。']);
    assert.equal(transmitted.sourceFragments, undefined);
  }
});

test('matching leaves sentence-internal excerpts whole instead of isolating a negation character', async () => {
  const prefix = '前面的完整上下文。'.repeat(12), denial = '不是另一个人。'.repeat(12);
  const originals = { full: prefix + denial, denial, partial: denial.slice(1) };
  let transmitted;
  const f = setup();
  f.client.startTurn = async args => {
    transmitted = JSON.parse(args.input[0].text.split('\n').at(-1));
    const turn = { id: 'answer', status: 'completed', items: [{ type: 'agentMessage', text: '{"body":"ok"}' }] };
    f.turns.set(args.threadId, turn); return { turn };
  };
  await f.ports.runMergeTurn({ prompt: 'rules', outputSchema: schema, candidates: [], texts: originals,
    evidence: Object.fromEntries(Object.entries(originals).map(([id, text]) => [id, {
      textId: id, sourceFingerprint: 'source', episodeIndex: 1, sceneIndex: 1,
      sourceSpan: { startByte: Buffer.byteLength(originals.full) - Buffer.byteLength(text),
        endByte: Buffer.byteLength(originals.full) }
    }])) });
  assert.equal(transmitted.texts.T3, originals.partial, 'a mid-sentence excerpt stays a directly readable string');
  for (const fragment of Object.values(transmitted.sourceFragments ?? {})) {
    assert.ok(fragment.trim()); assert.notEqual(fragment, '不');
  }
  for (const [index, text] of Object.values(originals).entries()) {
    const value = transmitted.texts[`T${index + 1}`];
    assert.equal(typeof value === 'string' ? value : value.map(part => typeof part === 'string' ? transmitted.sourceFragments[part] : part.text).join(''), text);
  }
});

test('a completed turn with an unavailable answer keeps its exact identity for recovery', async () => {
  let reads = 0, notify;
  const f = setup({ client: {
    subscribeNotifications: (_filter, listener) => { notify = listener; return () => {}; },
    readThread: async id => {
    reads++;
    notify({ method: 'turn/completed', params: { threadId: id, turn: { id: `${id}-turn`, status: 'completed', items: [] } } });
    return { thread: { id, status: { type: 'idle' }, turns: [{ id: `${id}-turn`, status: 'completed', items: [] }] } };
  } } });
  await assert.rejects(f.ports.runMergeTurn({ prompt: 'rules', outputSchema: schema }), {
    code: 'CODEX_AGENT_RECEIPT_UNAVAILABLE', outcomeUnknown: true, threadId: 'thread-1', turnId: 'thread-1-turn'
  });
  assert.equal(reads, 6);
  assert.deepEqual(f.events, [['start', 'thread-1']]);
  await assert.rejects(f.ports.reconcileMergeTurn({ threadId: 'thread-1', turnId: 'thread-1-turn', outputSchema: schema }),
    { outcomeUnknown: true });
  assert.deepEqual(f.events, [['start', 'thread-1']]);
});

test('timeout while awaiting a completed receipt retains the original identity without interrupting it', async () => {
  let notify;
  const f = setup({ ports: { turnTimeoutMs: 1000 }, client: {
    subscribeNotifications: (_filter, listener) => { notify = listener; return () => {}; },
    readThread: async id => {
      notify({ method: 'turn/completed', params: { threadId: id, turn: { id: `${id}-turn`, status: 'completed', items: [] } } });
      return { thread: { id, status: { type: 'idle' }, turns: [{ id: `${id}-turn`, status: 'completed', items: [] }] } };
    }
  } });
  await assert.rejects(f.ports.runMergeTurn({ prompt: 'rules', outputSchema: schema }), {
    code: 'SCREENPLAY_AGENT_TURN_TIMEOUT', outcomeUnknown: true, threadId: 'thread-1', turnId: 'thread-1-turn'
  });
  assert.deepEqual(f.events, [['start', 'thread-1']]);
});
