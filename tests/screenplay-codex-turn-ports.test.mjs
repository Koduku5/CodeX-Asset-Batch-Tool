import assert from 'node:assert/strict';
import test from 'node:test';

import { createScreenplayCodexTurnPorts } from '../src/server/screenplay-codex-turn-ports.mjs';

const fakeCodex = (events, starts) => ({
  startThread(options) {
    starts.push(options);
    return {
      async runStreamed(prompt, turnOptions) {
        starts.push({ prompt, turnOptions });
        return {
          events: (async function * () {
            for (const event of events) yield event;
          })()
        };
      }
    };
  }
});

test('candidate port records its thread identity and returns strict structured output', async () => {
  const starts = [];
  const identities = [];
  const output = {
    episodeIndex: 1,
    category: 'characters',
    sourceFingerprint: 'a'.repeat(64),
    candidates: []
  };
  const ports = createScreenplayCodexTurnPorts({
    createCodex: async () => fakeCodex([
      { type: 'thread.started', thread_id: 'thread-candidate-1' },
      { type: 'turn.started' },
      { type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(output) } },
      { type: 'turn.completed', usage: {} }
    ], starts),
    readRuntimeConfig: async () => ({ model: 'gpt-5.6-sol', reasoningEffort: 'high' }),
    resolveTurnId: async () => 'turn-candidate-1',
    workingDirectory: process.cwd()
  });

  const result = await ports.runCategoryTurn({
    prompt: '可编辑候选提示',
    episodeIndex: 1,
    category: 'characters',
    sourceFingerprint: 'a'.repeat(64),
    episode: { normalizedText: '林默入画。' },
    outputSchema: { type: 'object' },
    recordAttemptIdentity: async (identity) => identities.push(identity)
  });

  assert.deepEqual(identities, [{ threadId: 'thread-candidate-1', turnId: 'turn-candidate-1' }]);
  assert.deepEqual(result, {
    threadId: 'thread-candidate-1',
    turnId: 'turn-candidate-1',
    output,
    toolCalls: []
  });
  assert.equal(starts[0].model, 'gpt-5.6-sol');
  assert.equal(starts[0].modelReasoningEffort, 'high');
  assert.match(starts[1].prompt, /可编辑候选提示/u);
  assert.match(starts[1].prompt, /"normalizedText":"林默入画。"/u);
});

test('a screenplay turn deadline interrupts a hung event stream and releases its slot', async () => {
  const calls = [];
  const ports = createScreenplayCodexTurnPorts({
    createCodex: async () => ({
      startThread() {
        return {
          async runStreamed(_prompt, { signal }) {
            return {
              events: (async function * () {
                yield { type: 'thread.started', thread_id: 'thread-deadline' };
                await new Promise((resolve, reject) => {
                  signal.addEventListener('abort', () => reject(signal.reason), { once: true });
                });
              })()
            };
          }
        };
      }
    }),
    readRuntimeConfig: async () => ({ model: null, reasoningEffort: null }),
    resolveTurnId: async () => 'turn-deadline',
    workingDirectory: process.cwd(),
    turnTimeoutMs: 1_000,
    withAppServerClient: async (operation) => operation({
      async interruptTurn(threadId, turnId) { calls.push([threadId, turnId]); },
      async readThread(threadId) {
        return { thread: { id: threadId, turns: [{ id: 'turn-deadline', status: 'interrupted' }] } };
      }
    })
  });
  await assert.rejects(ports.runCategoryTurn({
    projectId: 'project-deadline',
    prompt: '候选占位',
    episodeIndex: 1,
    category: 'characters',
    sourceFingerprint: 'a'.repeat(64),
    episode: { normalizedText: '林默入画。' },
    outputSchema: { type: 'object' },
    recordAttemptIdentity: async () => {}
  }), { code: 'SCREENPLAY_AGENT_TURN_TIMEOUT' });
  assert.deepEqual(calls, [['thread-deadline', 'turn-deadline']]);
});

test('production identity comes from the App Server turn instead of a synthesized UUID', async () => {
  const reads = [];
  const identities = [];
  const ports = createScreenplayCodexTurnPorts({
    createCodex: async () => fakeCodex([
      { type: 'thread.started', thread_id: 'thread-real-identity' },
      { type: 'turn.started' },
      { type: 'item.completed', item: { type: 'agent_message', text: '{"candidates":[]}' } },
      { type: 'turn.completed', usage: {} }
    ], []),
    readRuntimeConfig: async () => ({ model: null, reasoningEffort: null }),
    withAppServerClient: async (operation) => operation({
      async readThread(threadId, options) {
        reads.push([threadId, options]);
        return {
          thread: {
            id: threadId,
            turns: [{ id: 'turn-real-from-app-server', status: 'inProgress', items: [] }]
          }
        };
      }
    }),
    workingDirectory: process.cwd()
  });

  const result = await ports.runCategoryTurn({
    prompt: '候选提示',
    episodeIndex: 1,
    category: 'characters',
    sourceFingerprint: 'a'.repeat(64),
    episode: { normalizedText: '林默入画。' },
    outputSchema: { type: 'object' },
    recordAttemptIdentity: async (identity) => identities.push(identity)
  });

  assert.deepEqual(reads, [[
    'thread-real-identity', { includeTurns: true }
  ]]);
  assert.deepEqual(identities, [{
    threadId: 'thread-real-identity', turnId: 'turn-real-from-app-server'
  }]);
  assert.equal(result.turnId, 'turn-real-from-app-server');
});

test('turn identity failure aborts the stream and interrupts the only real App Server turn before releasing capacity', async () => {
  const calls = [];
  let streamClosed = false;
  const ports = createScreenplayCodexTurnPorts({
    createCodex: async () => ({
      startThread() {
        return {
          async runStreamed() {
            return {
              events: (async function * () {
                try {
                  yield { type: 'thread.started', thread_id: 'thread-cleanup-1' };
                  await new Promise(() => {});
                } finally {
                  streamClosed = true;
                }
              })()
            };
          }
        };
      }
    }),
    readRuntimeConfig: async () => ({ model: null, reasoningEffort: null }),
    resolveTurnId: async () => {
      const error = new Error('identity lookup failed');
      error.code = 'CODEX_TURN_IDENTITY_UNAVAILABLE';
      throw error;
    },
    workingDirectory: process.cwd(),
    maximumConcurrentTurns: 1,
    withAppServerClient: async (operation) => operation({
      async readThread(threadId) {
        calls.push(['read', threadId]);
        return { thread: { id: threadId, turns: [{ id: 'turn-cleanup-1', status: 'inProgress' }] } };
      },
      async interruptTurn(threadId, turnId) {
        calls.push(['interrupt', threadId, turnId]);
      }
    })
  });

  await assert.rejects(ports.runCategoryTurn({
    projectId: 'project-cleanup',
    prompt: '候选占位',
    episodeIndex: 1,
    category: 'characters',
    sourceFingerprint: 'a'.repeat(64),
    episode: { normalizedText: '林默入画。' },
    outputSchema: { type: 'object' },
    recordAttemptIdentity: async () => {}
  }), { code: 'CODEX_TURN_IDENTITY_UNAVAILABLE' });

  assert.equal(streamClosed, true);
  assert.deepEqual(calls, [
    ['read', 'thread-cleanup-1'],
    ['interrupt', 'thread-cleanup-1', 'turn-cleanup-1']
  ]);
});

test('cancel resolves and persists the exact turn while turn identity lookup is still in flight', async () => {
  let reportThreadStarted;
  let releaseTurnIdentity;
  const threadStarted = new Promise((resolve) => { reportThreadStarted = resolve; });
  const turnIdentityGate = new Promise((resolve) => { releaseTurnIdentity = resolve; });
  const calls = [];
  const ports = createScreenplayCodexTurnPorts({
    createCodex: async () => ({
      startThread() {
        return {
          async runStreamed(_prompt, options) {
            return {
              events: (async function * () {
                yield { type: 'thread.started', thread_id: 'thread-cancel-resolving' };
                await new Promise((resolve, reject) => {
                  options.signal.addEventListener('abort', () => reject(options.signal.reason), {
                    once: true
                  });
                });
              })()
            };
          }
        };
      }
    }),
    readRuntimeConfig: async () => ({ model: null, reasoningEffort: null }),
    resolveTurnId: async () => {
      reportThreadStarted();
      await turnIdentityGate;
      return 'turn-cancel-resolving';
    },
    workingDirectory: process.cwd(),
    withAppServerClient: async (operation) => operation({
      async readThread(threadId) {
        calls.push(['read', threadId]);
        return {
          thread: {
            id: threadId,
            turns: [{ id: 'turn-cancel-resolving', status: 'inProgress' }]
          }
        };
      },
      async interruptTurn(threadId, turnId) {
        calls.push(['interrupt', threadId, turnId]);
      }
    })
  });
  const running = ports.runCategoryTurn({
    projectId: 'project-cancel-resolving',
    prompt: '候选占位',
    episodeIndex: 1,
    category: 'characters',
    sourceFingerprint: 'a'.repeat(64),
    episode: { normalizedText: '林默入画。' },
    outputSchema: { type: 'object' },
    recordAttemptIdentity: async () => {}
  });
  const runningOutcome = running.then(
    () => ({ status: 'fulfilled' }),
    (error) => ({ status: 'rejected', code: error?.code })
  );
  await threadStarted;

  const interruptions = await ports.interruptProjectTurns({
    projectId: 'project-cancel-resolving',
    retiredCalls: []
  });
  releaseTurnIdentity();
  const turnOutcome = await runningOutcome;
  const replayed = await ports.interruptProjectTurns({
    projectId: 'project-cancel-resolving',
    retiredCalls: [],
    previousInterruptions: interruptions
  });

  assert.deepEqual(interruptions, [{
    status: 'interrupt_requested',
    threadId: 'thread-cancel-resolving',
    turnId: 'turn-cancel-resolving'
  }]);
  assert.deepEqual(replayed, interruptions);
  assert.deepEqual(calls, [
    ['read', 'thread-cancel-resolving'],
    ['interrupt', 'thread-cancel-resolving', 'turn-cancel-resolving'],
    ['read', 'thread-cancel-resolving'],
    ['interrupt', 'thread-cancel-resolving', 'turn-cancel-resolving']
  ]);
  assert.deepEqual(turnOutcome, {
    status: 'rejected', code: 'SCREENPLAY_RUN_CANCELLED'
  });
});

test('an unproved stream interruption retains exact identity and reports an unknown outcome', async () => {
  const calls = [];
  let observedSignal;
  const ports = createScreenplayCodexTurnPorts({
    createCodex: async () => ({
      startThread() {
        return {
          async runStreamed(_prompt, options) {
            observedSignal = options.signal;
            return {
              events: (async function * () {
                yield { type: 'thread.started', thread_id: 'thread-stream-unknown' };
                const error = new Error('stream transport failed');
                error.code = 'APP_SERVER_STREAM_FAILED';
                throw error;
              })()
            };
          }
        };
      }
    }),
    readRuntimeConfig: async () => ({ model: null, reasoningEffort: null }),
    resolveTurnId: async () => 'turn-stream-unknown',
    workingDirectory: process.cwd(),
    withAppServerClient: async (operation) => operation({
      async interruptTurn(threadId, turnId) {
        calls.push(['interrupt', threadId, turnId]);
        throw new Error('interrupt transport failed');
      },
      async readThread(threadId, options) {
        calls.push(['read', threadId, options]);
        return {
          thread: {
            id: threadId,
            turns: [{ id: 'turn-stream-unknown', status: 'inProgress' }]
          }
        };
      }
    })
  });

  await assert.rejects(ports.runCategoryTurn({
    projectId: 'project-stream-unknown',
    prompt: '候选占位',
    episodeIndex: 1,
    category: 'characters',
    sourceFingerprint: 'a'.repeat(64),
    episode: { normalizedText: '林默入画。' },
    outputSchema: { type: 'object' },
    recordAttemptIdentity: async () => {}
  }), (error) => {
    assert.equal(error.code, 'APP_SERVER_STREAM_FAILED');
    assert.equal(error.outcomeUnknown, true);
    assert.equal(error.threadId, 'thread-stream-unknown');
    assert.equal(error.turnId, 'turn-stream-unknown');
    return true;
  });

  assert.equal(observedSignal.aborted, true);
  assert.deepEqual(calls, [
    ['interrupt', 'thread-stream-unknown', 'turn-stream-unknown'],
    ['read', 'thread-stream-unknown', { includeTurns: true }]
  ]);
});

test('identity cleanup aborts and interrupts before a stuck stream close can retain capacity', async () => {
  let observedSignal;
  let closeRequested = false;
  const calls = [];
  const ports = createScreenplayCodexTurnPorts({
    createCodex: async () => ({
      startThread() {
        return {
          async runStreamed(_prompt, options) {
            observedSignal = options.signal;
            let emitted = false;
            return {
              events: {
                [Symbol.asyncIterator]() {
                  return this;
                },
                async next() {
                  if (emitted) return new Promise(() => {});
                  emitted = true;
                  return {
                    done: false,
                    value: { type: 'thread.started', thread_id: 'thread-stuck-close' }
                  };
                },
                return() {
                  closeRequested = true;
                  return new Promise(() => {});
                }
              }
            };
          }
        };
      }
    }),
    readRuntimeConfig: async () => ({ model: null, reasoningEffort: null }),
    resolveTurnId: async () => {
      const error = new Error('identity lookup failed');
      error.code = 'CODEX_TURN_IDENTITY_UNAVAILABLE';
      throw error;
    },
    workingDirectory: process.cwd(),
    maximumConcurrentTurns: 1,
    withAppServerClient: async (operation) => operation({
      async readThread(threadId) {
        calls.push(['read', threadId]);
        return {
          thread: { id: threadId, turns: [{ id: 'turn-stuck-close', status: 'inProgress' }] }
        };
      },
      async interruptTurn(threadId, turnId) {
        calls.push(['interrupt', threadId, turnId]);
      }
    })
  });
  const running = ports.runCategoryTurn({
    projectId: 'project-stuck-close',
    prompt: '候选占位',
    episodeIndex: 1,
    category: 'characters',
    sourceFingerprint: 'a'.repeat(64),
    episode: { normalizedText: '林默入画。' },
    outputSchema: { type: 'object' },
    recordAttemptIdentity: async () => {}
  });
  const outcome = await Promise.race([
    running.then(
      () => ({ status: 'fulfilled' }),
      (error) => ({ status: 'rejected', error })
    ),
    new Promise((resolve) => setTimeout(() => resolve({ status: 'timed_out' }), 500))
  ]);

  assert.equal(outcome.status, 'rejected');
  assert.equal(outcome.error.code, 'CODEX_TURN_IDENTITY_UNAVAILABLE');
  assert.equal(outcome.error.outcomeUnknown, true);
  assert.equal(outcome.error.threadId, 'thread-stuck-close');
  assert.equal(outcome.error.turnId, 'turn-stuck-close');
  assert.equal(observedSignal.aborted, true);
  assert.equal(closeRequested, true);
  assert.deepEqual(calls, [
    ['read', 'thread-stuck-close'],
    ['interrupt', 'thread-stuck-close', 'turn-stuck-close']
  ]);
});

test('identity persistence failure keeps the exact turn and cannot become a known retryable failure', async () => {
  const calls = [];
  let observedSignal;
  let streamClosed = false;
  const ports = createScreenplayCodexTurnPorts({
    createCodex: async () => ({
      startThread() {
        return {
          async runStreamed(_prompt, options) {
            observedSignal = options.signal;
            return {
              events: (async function * () {
                try {
                  yield { type: 'thread.started', thread_id: 'thread-record-failure' };
                  await new Promise(() => {});
                } finally {
                  streamClosed = true;
                }
              })()
            };
          }
        };
      }
    }),
    readRuntimeConfig: async () => ({ model: null, reasoningEffort: null }),
    resolveTurnId: async () => 'turn-record-failure',
    workingDirectory: process.cwd(),
    withAppServerClient: async (operation) => operation({
      async interruptTurn(threadId, turnId) {
        calls.push(['interrupt', threadId, turnId]);
      }
    })
  });

  await assert.rejects(ports.runCategoryTurn({
    projectId: 'project-record-failure',
    prompt: '候选占位',
    episodeIndex: 1,
    category: 'characters',
    sourceFingerprint: 'a'.repeat(64),
    episode: { normalizedText: '林默入画。' },
    outputSchema: { type: 'object' },
    recordAttemptIdentity: async () => {
      const error = new Error('identity journal write failed');
      error.code = 'EPERM';
      throw error;
    }
  }), (error) => {
    assert.equal(error.code, 'EPERM');
    assert.equal(error.outcomeUnknown, true);
    assert.equal(error.threadId, 'thread-record-failure');
    assert.equal(error.turnId, 'turn-record-failure');
    return true;
  });

  assert.equal(observedSignal.aborted, true);
  assert.equal(streamClosed, true);
  assert.deepEqual(calls, [[
    'interrupt', 'thread-record-failure', 'turn-record-failure'
  ]]);
});

test('world port reports tool use for the Supervisor to reject', async () => {
  const ports = createScreenplayCodexTurnPorts({
    createCodex: async () => fakeCodex([
      { type: 'thread.started', thread_id: 'thread-world-1' },
      { type: 'item.completed', item: { type: 'command_execution', command: 'pwd', status: 'completed' } },
      { type: 'item.completed', item: { type: 'agent_message', text: '{"genre":"悬疑","content":"都市。"}' } },
      { type: 'turn.completed', usage: {} }
    ], []),
    readRuntimeConfig: async () => ({ model: null, reasoningEffort: null }),
    resolveTurnId: async () => 'turn-world-1',
    workingDirectory: process.cwd()
  });
  const identities = [];
  const result = await ports.runWorldTurn({
    prompt: '可编辑世界观提示',
    model: 'gpt-5.6-sol',
    taskData: { normalizedScreenplay: '第一集' },
    outputSchema: { type: 'object' },
    recordInvocationIdentity: async (identity) => identities.push(identity)
  });

  assert.deepEqual(identities, [{
    threadId: 'thread-world-1', turnId: 'turn-world-1', threadMode: 'new_thread'
  }]);
  assert.equal(result.status, 'completed');
  assert.equal(result.toolCalls.length, 1);
  assert.deepEqual(result.output, { genre: '悬疑', content: '都市。' });
});

test('one episode session occupies one top-level slot while its five category children fan out', async () => {
  const categories = ['characters', 'extras', 'scenes', 'props', 'creatures'];
  let activeChildren = 0;
  let maximumActiveChildren = 0;
  let enteredChildren = 0;
  let releaseChildren;
  const allChildrenEntered = new Promise((resolve) => { releaseChildren = resolve; });
  let mergeStarted = false;
  let nextTurn = 0;
  const ports = createScreenplayCodexTurnPorts({
    createCodex: async () => ({
      startThread() {
        return {
          async runStreamed(prompt) {
            const category = categories.find((value) => prompt.includes(`\"category\":\"${value}\"`));
            if (category === undefined) mergeStarted = true;
            return {
              events: (async function * () {
                yield { type: 'thread.started', thread_id: `thread-${++nextTurn}` };
                if (category !== undefined) {
                  activeChildren += 1;
                  maximumActiveChildren = Math.max(maximumActiveChildren, activeChildren);
                  enteredChildren += 1;
                  if (enteredChildren === categories.length) releaseChildren();
                  await allChildrenEntered;
                  activeChildren -= 1;
                }
                yield {
                  type: 'item.completed',
                  item: { type: 'agent_message', text: category === undefined ? '{\"operations\":[]}' : '{\"candidates\":[]}' }
                };
                yield { type: 'turn.completed', usage: {} };
              })()
            };
          }
        };
      }
    }),
    readRuntimeConfig: async () => ({ model: null, reasoningEffort: null }),
    resolveTurnId: async () => `turn-${nextTurn + 1}`,
    workingDirectory: process.cwd(),
    maximumConcurrentTurns: 1
  });

  const episode = ports.runEpisodeSession({
    runCategoryTurns: (runCategoryTurn) => Promise.all(categories.map((category) => (
      runCategoryTurn({
        prompt: '候选占位',
        episodeIndex: 1,
        category,
        sourceFingerprint: 'a'.repeat(64),
        episode: { normalizedText: '完整单集 JSON' },
        outputSchema: { type: 'object' },
        recordAttemptIdentity: async () => {}
      })
    )))
  });
  const merge = ports.runMergeTurn({ prompt: '归并占位', outputSchema: { type: 'object' } });
  await episode;
  assert.equal(mergeStarted, false);
  await merge;

  assert.equal(maximumActiveChildren, 5);
  assert.equal(enteredChildren, 5);
  assert.equal(mergeStarted, true);
});

test('candidate and merge turns share the same configured top-level capacity', async () => {
  let releaseCandidate;
  let candidateIdentityRecorded;
  let mergeStarted;
  const candidateGate = new Promise((resolve) => { releaseCandidate = resolve; });
  const candidateRecorded = new Promise((resolve) => { candidateIdentityRecorded = resolve; });
  const mergeEntered = new Promise((resolve) => { mergeStarted = resolve; });
  let nextTurn = 0;
  const ports = createScreenplayCodexTurnPorts({
    createCodex: async () => ({
      startThread() {
        return {
          async runStreamed(prompt) {
            const candidate = prompt.includes('候选占位');
            return {
              events: (async function * () {
                yield { type: 'thread.started', thread_id: candidate ? 'thread-candidate' : 'thread-merge' };
                if (candidate) await candidateGate;
                else mergeStarted();
                yield {
                  type: 'item.completed',
                  item: {
                    type: 'agent_message',
                    text: candidate
                      ? '{"episodeIndex":1,"category":"characters","sourceFingerprint":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","candidates":[]}'
                      : '{"operations":[]}'
                  }
                };
                yield { type: 'turn.completed', usage: {} };
              })()
            };
          }
        };
      }
    }),
    readRuntimeConfig: async () => ({ model: null, reasoningEffort: null }),
    resolveTurnId: async () => `turn-${++nextTurn}`,
    workingDirectory: process.cwd(),
    maximumConcurrentTurns: 1
  });

  const candidate = ports.runCategoryTurn({
    prompt: '候选占位',
    episodeIndex: 1,
    category: 'characters',
    sourceFingerprint: 'a'.repeat(64),
    episode: { normalizedText: '林默入画。' },
    outputSchema: { type: 'object' },
    recordAttemptIdentity: async () => candidateIdentityRecorded()
  });
  await candidateRecorded;
  const merge = ports.runMergeTurn({ prompt: '归并占位', outputSchema: { type: 'object' } });
  const overlapped = await Promise.race([
    mergeEntered.then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), 100))
  ]);
  releaseCandidate();
  await Promise.all([candidate, merge]);

  assert.equal(overlapped, false);
});

test('project cancellation aborts the exact active SDK turn and reports its identity', async () => {
  let identityStarted;
  const started = new Promise((resolve) => { identityStarted = resolve; });
  const appServerCalls = [];
  const ports = createScreenplayCodexTurnPorts({
    createCodex: async () => ({
      startThread() {
        return {
          async runStreamed(_prompt, options) {
            return {
              events: (async function * () {
                yield { type: 'thread.started', thread_id: 'thread-cancel-1' };
                identityStarted();
                await new Promise((resolve, reject) => {
                  options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
                });
                yield { type: 'turn.completed', usage: {} };
              })()
            };
          }
        };
      }
    }),
    readRuntimeConfig: async () => ({ model: null, reasoningEffort: null }),
    resolveTurnId: async () => 'turn-cancel-1',
    workingDirectory: process.cwd(),
    withAppServerClient: async (operation) => operation({
      async interruptTurn(threadId, turnId) {
        appServerCalls.push(['interrupt', threadId, turnId]);
      }
    })
  });
  const running = ports.runCategoryTurn({
    projectId: 'project-cancel',
    prompt: '候选占位',
    episodeIndex: 1,
    category: 'characters',
    sourceFingerprint: 'a'.repeat(64),
    episode: { normalizedText: '林默入画。' },
    outputSchema: { type: 'object' },
    recordAttemptIdentity: async () => {}
  });
  await started;

  const interrupted = await ports.interruptProjectTurns({
    projectId: 'project-cancel',
    retiredCalls: [{
      turns: [{ threadId: 'thread-cancel-1', turnId: 'turn-cancel-1' }]
    }]
  });

  assert.deepEqual(appServerCalls, [['interrupt', 'thread-cancel-1', 'turn-cancel-1']]);
  assert.deepEqual(interrupted, [{
    status: 'interrupt_requested', threadId: 'thread-cancel-1', turnId: 'turn-cancel-1'
  }]);
  await assert.rejects(running, /SCREENPLAY_RUN_CANCELLED/u);
});

test('project cancellation closes the pre-runtime registration window before an SDK turn can start', async () => {
  let releaseRuntimeConfig;
  let runtimeConfigEntered;
  const runtimeGate = new Promise((resolve) => { releaseRuntimeConfig = resolve; });
  const runtimeEntered = new Promise((resolve) => { runtimeConfigEntered = resolve; });
  let createCodexCalls = 0;
  const ports = createScreenplayCodexTurnPorts({
    createCodex: async () => {
      createCodexCalls += 1;
      throw new Error('cancelled work must not create Codex');
    },
    readRuntimeConfig: async () => {
      runtimeConfigEntered();
      await runtimeGate;
      return { model: null, reasoningEffort: null };
    },
    resolveTurnId: async () => 'turn-cancel-before-runtime',
    workingDirectory: process.cwd()
  });
  const running = ports.runProductionNoteTurn({
    projectId: 'project-cancel-before-runtime',
    prompt: '制作说明占位',
    input: { assetId: 'CHAR-001' },
    outputSchema: { type: 'object' }
  });
  await runtimeEntered;

  assert.deepEqual(await ports.interruptProjectTurns({
    projectId: 'project-cancel-before-runtime'
  }), [{
    status: 'interrupt_requested_before_identity', threadId: null, turnId: null
  }]);
  releaseRuntimeConfig();

  await assert.rejects(running, /SCREENPLAY_RUN_CANCELLED/u);
  assert.equal(createCodexCalls, 0);
});

test('restart cancellation reconciles a persisted exact turn through App Server thread read', async () => {
  const calls = [];
  const ports = createScreenplayCodexTurnPorts({
    createCodex: async () => { throw new Error('no new SDK turn expected'); },
    readRuntimeConfig: async () => ({ model: null, reasoningEffort: null }),
    workingDirectory: process.cwd(),
    withAppServerClient: async (operation) => operation({
      async interruptTurn(threadId, turnId) {
        calls.push(['interrupt', threadId, turnId]);
        throw new Error('transport outcome unknown');
      },
      async readThread(threadId, options) {
        calls.push(['read', threadId, options]);
        return {
          thread: {
            id: threadId,
            turns: [{ id: 'turn-persisted-1', status: 'completed', items: [] }]
          }
        };
      }
    })
  });

  const reconciled = await ports.interruptProjectTurns({
    projectId: 'project-restarted-cancel',
    retiredCalls: [{
      admissionId: 'admission-1',
      kind: 'world',
      key: 'world-overview',
      operationId: 'world-operation-1',
      turns: [{ threadId: 'thread-persisted-1', turnId: 'turn-persisted-1' }]
    }]
  });

  assert.deepEqual(calls, [
    ['interrupt', 'thread-persisted-1', 'turn-persisted-1'],
    ['read', 'thread-persisted-1', { includeTurns: true }]
  ]);
  assert.deepEqual(reconciled, [{
    status: 'terminal_reconciled',
    threadId: 'thread-persisted-1',
    turnId: 'turn-persisted-1',
    turnStatus: 'completed'
  }]);
});

test('cancel replay reads a persisted interruption outcome before deciding whether to dispatch again', async () => {
  const calls = [];
  const ports = createScreenplayCodexTurnPorts({
    createCodex: async () => { throw new Error('no SDK turn expected'); },
    readRuntimeConfig: async () => ({ model: null, reasoningEffort: null }),
    workingDirectory: process.cwd(),
    withAppServerClient: async (operation) => operation({
      async interruptTurn() { calls.push(['unexpected-interrupt']); },
      async readThread(threadId, options) {
        calls.push(['read', threadId, options]);
        return {
          thread: {
            id: threadId,
            turns: [{ id: 'turn-persisted-2', status: 'interrupted', items: [] }]
          }
        };
      }
    })
  });

  const result = await ports.interruptProjectTurns({
    projectId: 'project-replayed-cancel',
    retiredCalls: [{ turns: [{ threadId: 'thread-persisted-2', turnId: 'turn-persisted-2' }] }],
    previousInterruptions: [{
      status: 'interrupt_requested', threadId: 'thread-persisted-2', turnId: 'turn-persisted-2'
    }]
  });

  assert.deepEqual(calls, [[
    'read', 'thread-persisted-2', { includeTurns: true }
  ]]);
  assert.deepEqual(result, [{
    status: 'terminal_reconciled',
    threadId: 'thread-persisted-2',
    turnId: 'turn-persisted-2',
    turnStatus: 'interrupted'
  }]);
});

test('a runStreamed transport failure after dispatch is outcome-unknown before identity', async () => {
  const failure = Object.assign(new Error('stream admission response was lost'), {
    code: 'CODEX_STREAM_ADMISSION_LOST'
  });
  const ports = createScreenplayCodexTurnPorts({
    createCodex: async () => ({
      startThread() {
        return {
          async runStreamed() { throw failure; }
        };
      }
    }),
    readRuntimeConfig: async () => ({ model: null, reasoningEffort: null }),
    workingDirectory: process.cwd()
  });

  await assert.rejects(ports.runProductionNoteTurn({
    projectId: 'project-dispatch-unknown',
    prompt: '制作说明占位',
    input: { assetId: 'CHAR-001' },
    outputSchema: { type: 'object' }
  }), (error) => {
    assert.equal(error, failure);
    assert.equal(error.outcomeUnknown, true);
    assert.equal(error.threadId, undefined);
    assert.equal(error.turnId, undefined);
    return true;
  });
});

test('a completed production-note turn with invalid JSON retains its exact settled identity', async () => {
  const ports = createScreenplayCodexTurnPorts({
    createCodex: async () => fakeCodex([
      { type: 'thread.started', thread_id: 'thread-note-invalid-json' },
      {
        type: 'item.completed',
        item: { type: 'agent_message', text: '这不是 JSON' }
      },
      { type: 'turn.completed', usage: {} }
    ], []),
    readRuntimeConfig: async () => ({ model: null, reasoningEffort: null }),
    resolveTurnId: async () => 'turn-note-invalid-json',
    workingDirectory: process.cwd()
  });

  await assert.rejects(ports.runProductionNoteTurn({
    projectId: 'project-invalid-json',
    prompt: '制作说明占位',
    input: { assetId: 'CHAR-001' },
    outputSchema: { type: 'object' }
  }), (error) => {
    assert.equal(error.code, 'CODEX_AGENT_OUTPUT_INVALID');
    assert.equal(error.outcomeUnknown, false);
    assert.equal(error.threadId, 'thread-note-invalid-json');
    assert.equal(error.turnId, 'turn-note-invalid-json');
    assert.equal(error.turnStatus, 'completed_invalid');
    return true;
  });
});

test('an event iterator failure before thread.started is outcome-unknown without inventing identity', async () => {
  const failure = Object.assign(new Error('stream failed before the first event'), {
    code: 'CODEX_STREAM_FIRST_EVENT_LOST'
  });
  const ports = createScreenplayCodexTurnPorts({
    createCodex: async () => ({
      startThread() {
        return {
          async runStreamed() {
            return {
              events: {
                [Symbol.asyncIterator]() {
                  return {
                    async next() { throw failure; }
                  };
                }
              }
            };
          }
        };
      }
    }),
    readRuntimeConfig: async () => ({ model: null, reasoningEffort: null }),
    workingDirectory: process.cwd()
  });

  await assert.rejects(ports.runProductionNoteTurn({
    projectId: 'project-first-event-unknown',
    prompt: '制作说明占位',
    input: { assetId: 'CHAR-001' },
    outputSchema: { type: 'object' }
  }), (error) => {
    assert.equal(error, failure);
    assert.equal(error.outcomeUnknown, true);
    assert.equal(error.threadId, undefined);
    assert.equal(error.turnId, undefined);
    return true;
  });
});

test('production-note recovery reads the exact persisted turn without dispatching a new one', async () => {
  const calls = [];
  const ports = createScreenplayCodexTurnPorts({
    createCodex: async () => { throw new Error('recovery must not create Codex'); },
    readRuntimeConfig: async () => ({ model: null, reasoningEffort: null }),
    workingDirectory: process.cwd(),
    withAppServerClient: async (operation) => operation({
      async readThread(threadId, options) {
        calls.push(['read', threadId, options]);
        return {
          thread: {
            id: threadId,
            turns: [{ id: 'turn-note-persisted', status: 'failed', items: [] }]
          }
        };
      }
    })
  });

  assert.deepEqual(await ports.reconcileProductionNoteTurn({
    threadId: 'thread-note-persisted',
    turnId: 'turn-note-persisted'
  }), {
    status: 'terminal_reconciled',
    threadId: 'thread-note-persisted',
    turnId: 'turn-note-persisted',
    turnStatus: 'failed'
  });
  assert.deepEqual(calls, [[
    'read', 'thread-note-persisted', { includeTurns: true }
  ]]);
});

test('an event stream that ends before thread.started remains outcome-unknown', async () => {
  const ports = createScreenplayCodexTurnPorts({
    createCodex: async () => fakeCodex([], []),
    readRuntimeConfig: async () => ({ model: null, reasoningEffort: null }),
    workingDirectory: process.cwd()
  });

  await assert.rejects(ports.runProductionNoteTurn({
    projectId: 'project-empty-stream',
    prompt: '制作说明占位',
    input: { assetId: 'CHAR-001' },
    outputSchema: { type: 'object' }
  }), (error) => {
    assert.equal(error.outcomeUnknown, true);
    assert.equal(error.threadId, undefined);
    assert.equal(error.turnId, undefined);
    return true;
  });
});

test('a non-consumable streamed response is outcome-unknown after dispatch', async () => {
  const ports = createScreenplayCodexTurnPorts({
    createCodex: async () => ({
      startThread() {
        return {
          async runStreamed() { return { events: null }; }
        };
      }
    }),
    readRuntimeConfig: async () => ({ model: null, reasoningEffort: null }),
    workingDirectory: process.cwd()
  });

  await assert.rejects(ports.runProductionNoteTurn({
    projectId: 'project-invalid-stream',
    prompt: '制作说明占位',
    input: { assetId: 'CHAR-001' },
    outputSchema: { type: 'object' }
  }), (error) => {
    assert.match(error.message, /未返回事件流/u);
    assert.equal(error.outcomeUnknown, true);
    return true;
  });
});
