import assert from 'node:assert/strict';
import test from 'node:test';
import { createForeignImagegenCompletionVerifier } from '../src/server/imagegen-foreign-account-completion.mjs';

const identity = {
  projectId: 'old-project', projectRootIdentity: 'old-root', lane: 'generation',
  executionId: 'old-execution', slot: 1, claimId: 'old-claim', nonce: 'old-nonce',
  fenceEpoch: 0, runtimeGeneration: 'a'.repeat(32), threadId: 'old-thread',
  turnId: 'old-turn', itemId: 'old-item'
};
const receipt = { ...identity, state: 'image_started',
  imageStartedAt: '2026-09-04T12:08:35.000Z', savedPath: null, pngSha256: null };
const response = () => ({ thread: { id: identity.threadId, turns: [{
  id: identity.turnId, status: 'completed', items: [{
    type: 'imageGeneration', id: identity.itemId, status: 'failed', result: '', savedPath: null
  }]
}] } });
const input = () => ({ accountIdentityHash: 'b'.repeat(64),
  snapshot: { reservations: [{ identity: { ...identity }, publicationPermit: null }], queues: [] },
  withdrawals: [], client: { readThread: async () => response() }
});

test('only exact terminal failed no-image work stops blocking another account; proof is cached', async () => {
  let reads = 0;
  const verify = createForeignImagegenCompletionVerifier({ readReceipt: async () => receipt });
  const args = input();
  args.client.readThread = async (threadId, options) => {
    reads += 1;
    assert.equal(threadId, identity.threadId);
    assert.deepEqual(options, { includeTurns: true });
    return response();
  };
  assert.equal(await verify(args), true);
  assert.equal(await verify({ ...args, client: null }), true);
  assert.equal(reads, 1);
  args.snapshot.reservations[0].identity.nonce = 'replacement-nonce';
  assert.equal(await verify(args), false, 'a changed claim cannot inherit proof');
});

test('source history fallback proves a terminal old thread missing from the managed CODEX_HOME', async () => {
  let fallbackReads = 0;
  const verify = createForeignImagegenCompletionVerifier({
    readReceipt: async () => receipt,
    readTerminalThread: async ({ threadId, includeTurns, primaryError }) => {
      fallbackReads += 1;
      assert.equal(threadId, identity.threadId);
      assert.equal(includeTurns, true);
      assert.match(primaryError.message, /thread not loaded/u);
      return response();
    }
  });
  const args = input();
  args.client.readThread = async () => { throw new Error('thread not loaded'); };
  assert.equal(await verify(args), true);
  assert.equal(fallbackReads, 1);
});

for (const [name, change] of [
  ['pending request', args => { args.snapshot.queues = [{ pending: [{}] }]; }],
  ['pending withdrawal', args => { args.withdrawals = [{}]; }],
  ['prepared publication', args => { args.snapshot.reservations[0].publicationPermit = {}; }],
  ['no official client', args => { args.client = null; }],
  ['active turn', args => { args.client.readThread = async () => {
    const data = response(); data.thread.turns[0].status = 'inProgress'; return data;
  }; }],
  ['wrong image item', args => { args.client.readThread = async () => {
    const data = response(); data.thread.turns[0].items[0].id = 'another-item'; return data;
  }; }],
  ['unavailable evidence', args => { args.client.readThread = async () => { throw new Error('offline'); }; }],
  ['saved image', args => { args.client.readThread = async () => {
    const data = response(); Object.assign(data.thread.turns[0].items[0], {
      status: 'completed', savedPath: '/images/result.png', result: 'result'
    }); return data;
  }; }]
]) test(`foreign account protection remains for ${name}`, async () => {
  const args = input(); change(args);
  const verify = createForeignImagegenCompletionVerifier({ readReceipt: async () => receipt });
  assert.equal(await verify(args), false);
});

for (const [name, changed] of [
  ['missing', null], ['nonce mismatch', { ...receipt, nonce: 'different' }],
  ['thread mismatch', { ...receipt, threadId: 'different' }],
  ['local image', { ...receipt, savedPath: '/images/local.png' }],
  ['image hash', { ...receipt, pngSha256: 'c'.repeat(64) }],
  ['exception overlay', { ...receipt, state: 'integrity_blocked' }]
]) test(`foreign account protection remains for ${name} receipt`, async () => {
  const verify = createForeignImagegenCompletionVerifier({ readReceipt: async () => changed });
  assert.equal(await verify(input()), false);
});
