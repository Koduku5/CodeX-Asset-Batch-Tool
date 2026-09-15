import test from 'node:test';
import assert from 'node:assert/strict';
import { runHostEpisodeSession } from '../src/server/screenplay-pipeline/host-episode-session.mjs';
import { episodeCandidateOutputSchema } from '../src/server/screenplay-pipeline/episode-candidate-schema.mjs';
import { createDirectoryReferenceExchange } from '../src/server/screenplay-pipeline/directory-reference-exchange.mjs';

test('directory lookup exposes unread pages and recovers saved lookups without repeating model calls', async () => {
  const requests = {}, calls = [];
  const sourceFingerprint = 'f'.repeat(64);
  const directory = { revision: 'revision-1', entities: Array.from({ length: 201 }, (_, i) => ({ entityId: `e${i}`,
    name: i === 200 ? '后页别称对象' : `人物${i}`, category: 'characters', aliases: [], identityFacts: [], relationships: [], evidence: [] })), visuals: [] };
  let fail = true;
  const invocation = { phase: 'extract', directory, episode: { text: '本集' }, projectId: 'p', session: { requests },
    authorizeDispatch: async () => {}, recordInvocationIdentity: async () => {},
    recordRequest: async (key, value) => { requests[key] = value; }, onChildResult: async () => {},
    tasks: [{ category: 'people', execute: true, attempt: 1, prompt: '规则', instruction: null,
      outputSchema: episodeCandidateOutputSchema({ episodeIndex: 1, category: 'people', sourceFingerprint }) }] };
  const runTurn = async input => {
    const page = createDirectoryReferenceExchange(directory).decode(input.taskData).directory;
    calls.push(page);
    const identity = { threadId: `thread-${calls.length}`, turnId: 'turn' };
    await input.recordIdentity(identity);
    if (calls.length === 1) {
      assert.equal(page.truncated, true);
      assert.equal(page.nextCursor, '200');
      return { ...identity, toolCalls: [], output: {
        episodeIndex: 1, category: 'people', sourceFingerprint, entities: [], quotePool: [],
        directoryRequest: { cursor: '200', entityIds: [] }
      } };
    }
    assert.equal(page.entities[0].entityId, 'e200');
    assert.equal(page.truncated, false);
    if (fail) throw Object.assign(new Error('receipt not yet durable'), { ...identity, outcomeUnknown: true });
    return { ...identity, toolCalls: [], output: {
      episodeIndex: 1, category: 'people', sourceFingerprint, entities: [], quotePool: [], directoryRequest: null
    } };
  };
  const reconcileTurn = async ({ threadId }) => {
    assert.equal(threadId, 'thread-2');
    return { threadId, turnId: 'turn', toolCalls: [], output: {
      episodeIndex: 1, category: 'people', sourceFingerprint, entities: [], quotePool: [], directoryRequest: null
    } };
  };
  await assert.rejects(runHostEpisodeSession({ invocation, runTurn, reconcileTurn }), { outcomeUnknown: true });
  fail = false;
  const result = await runHostEpisodeSession({ invocation, runTurn, reconcileTurn });
  assert.equal(calls.length, 2);
  assert.deepEqual(result.results[0].output, { episodeIndex: 1, category: 'people', sourceFingerprint, entities: [] });
});
