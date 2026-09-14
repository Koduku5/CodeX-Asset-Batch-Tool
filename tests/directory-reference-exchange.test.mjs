import test from 'node:test';
import assert from 'node:assert/strict';
import { runHostEpisodeSession } from '../src/server/screenplay-pipeline/host-episode-session.mjs';
import { episodeCandidateOutputSchema } from '../src/server/screenplay-pipeline/episode-candidate-schema.mjs';
import { createDirectoryReferenceExchange } from '../src/server/screenplay-pipeline/directory-reference-exchange.mjs';
import { projectPropsOutput } from '../src/server/screenplay-pipeline/props-output-exchange.mjs';

test('reference exchange is a lossless bijection, including collisions, revisions and text that resembles IDs', () => {
  const directory = { entities: [{ entityId: '@e0' }, { entityId: 'entity-other' }], visuals: [{ visualId: 'visual-1', entityId: '@e0' }] };
  const exchange = createDirectoryReferenceExchange(directory);
  const input = { directory, sourceQuotes: [{ id: 0, text: '@e0' }], entities: [{ name: '@e0', existingEntityId: '@e0',
    revision: { mergeEntityIds: ['entity-other'], evidence: [{ sceneIndex: 1, text: 'entity-other' }] },
    visualForms: [{ existingVisualId: 'visual-1', visualDescription: 'visual-1' }] }] };
  const encoded = exchange.encode(input);
  assert.notEqual(encoded.directory.entities[0].entityId, '@e0');
  assert.equal(encoded.entities[0].name, '@e0');
  assert.deepEqual(exchange.decode(encoded), input);
  assert.equal(exchange.decode({ existingEntityId: '@@e999' }).existingEntityId, '@@e999', 'unknown refs are not guessed');
  assert.notEqual(createDirectoryReferenceExchange({ ...directory, entities: [...directory.entities].reverse() }).revision, exchange.revision);
});

test('unknown remote result is reconciled using the same short reference namespace without redispatch', async () => {
  const requests = {};
  const directory = { entities: [{ entityId: 'entity-original-long-id', category: 'props', name: '水杯', aliases: [], identityFacts: [], relationships: [], evidence: [] }], visuals: [] };
  const invocation = { phase: 'extract', directory, episode: { text: '原文' }, session: { requests },
    tasks: [{ category: 'props', execute: true, attempt: 1, prompt: '提取', outputSchema: episodeCandidateOutputSchema({ episodeIndex: 1, category: 'props', sourceFingerprint: 'f'.repeat(64), version: 16 }) }],
    authorizeDispatch: async () => {}, recordInvocationIdentity: async () => {}, onChildResult: async () => {},
    recordRequest: async (key, value) => { requests[key] = value; } };
  let calls = 0;
  const runTurn = async input => {
    calls++;
    await input.recordIdentity({ threadId: 'pending', turnId: 'one' });
    throw Object.assign(new Error('unknown'), { outcomeUnknown: true });
  };
  await assert.rejects(runHostEpisodeSession({ invocation, runTurn }), { outcomeUnknown: true });
  const result = await runHostEpisodeSession({ invocation, runTurn, reconcileTurn: async () => ({ threadId: 'pending', turnId: 'one', toolCalls: [],
    output: projectPropsOutput({ episodeIndex: 1, category: 'props', sourceFingerprint: 'f'.repeat(64), entities: [{ name: '水杯', aliases: [], revision: null,
      existingEntityId: '@e0', evidence: [0], visualForms: [{ proposedName: '水杯', existingVisualId: null,
        scriptSetting: '', visualDescription: '', scriptSettingEvidence: [], evidence: [], occurrenceFacts: [0],
        visualScope: { basis: 'observation', appliesTo: [0], temporaryStates: [] } }] }],
      quotePool: [{ sceneIndex: 1, text: '原文' }], directoryRequest: null }) }) });
  assert.equal(result.results[0].error, undefined);
  assert.equal(result.results[0].output.entities[0].existingEntityId, 'entity-original-long-id');
  assert.equal(calls, 1);
  const changed = { ...invocation, directory: { ...directory, entities: directory.entities.map(entity => ({ ...entity, entityId: 'entity-different-long-id' })) } };
  assert.equal((await runHostEpisodeSession({ invocation: changed, runTurn })).results[0].error.code, 'SCREENPLAY_RULES_CHANGED');
  assert.equal(calls, 1, 'even indistinguishable short labels must not reuse a receipt from a different underlying directory');
});

for (const category of ['props', 'people', 'scenes', 'creatures']) test(`${category} host uses short directory references and restores exact IDs through lookup, final answer, and replay`, async () => {
  const id = 'entity-0123456789abcdef01234567', visualId = 'visual-0123456789abcdef01234567';
  const requests = {}, captured = [];
  const directory = { revision: 'r1', entities: [{ entityId: id, category: category === 'people' ? 'characters' : category, name: '水杯', aliases: [], identityFacts: [], relationships: [],
    evidence: [{ sceneIndex: 1, text: id }] }], visuals: [{ entityId: id, visualId, label: '水杯', visualDescription: '', evidence: [] }] };
  if (category === 'people') directory.entities.push({ entityId: 'entity-master-original-id', category: 'characters', name: '主人',
    aliases: [], identityFacts: [], relationships: [], evidence: [] });
  const schema = episodeCandidateOutputSchema({ episodeIndex: 2, category, sourceFingerprint: 'f'.repeat(64), version: 16 });
  const invocation = { phase: 'extract', episode: { text: '水杯' }, directory, session: { requests },
    tasks: [{ category, execute: true, attempt: 1, prompt: '提取道具', outputSchema: schema }],
    authorizeDispatch: async () => {}, recordInvocationIdentity: async () => {}, onChildResult: async () => {},
    recordRequest: async (key, value) => { requests[key] = value; } };
  let calls = 0;
  const runTurn = async ({ taskData }) => {
    captured.push(taskData);
    calls++;
    const entityRef = taskData.directory.entities[0].entityId;
    assert.ok(entityRef.length < id.length, 'do not repeatedly output long opaque IDs');
    const visualRef = taskData.directory.visuals[0].visualId;
    const quote = { sceneIndex: 1, text: '水杯' };
    return { threadId: `t${calls}`, turnId: 'one', toolCalls: [], output: projectPropsOutput({ episodeIndex: 2, category, sourceFingerprint: 'f'.repeat(64),
      entities: calls === 1 ? [] : [{ ...(category === 'people' ? { category: 'characters', subjectKind: 'individual',
        identityFacts: [{ statement: '管家', qualification: '自称', existingFactId: 'fact-kept', evidence: [0] }],
        relationships: [{ targetName: '主人', targetEntityIndex: null, relation: '雇员', qualification: '曾经',
          existingFactId: 'relation-kept', existingTargetEntityId: captured[0].directory.entities[1].entityId, evidence: [0] }] } : {}), name: '水杯', aliases: [], revision: null, existingEntityId: entityRef, evidence: [0],
        visualForms: [{ proposedName: '水杯', existingVisualId: visualRef, scriptSetting: '', visualDescription: '',
          scriptSettingEvidence: [], evidence: [], occurrenceFacts: [0], visualScope: { basis: 'observation', appliesTo: [0], temporaryStates: [] } }] }],
      quotePool: calls === 1 ? [] : [quote], directoryRequest: calls === 1 ? { cursor: null, entityIds: [entityRef] } : null }) };
  };
  const first = await runHostEpisodeSession({ invocation, runTurn });
  assert.equal(first.results[0].error, undefined);
  assert.equal(first.results[0].output.entities[0].existingEntityId, id);
  assert.equal(first.results[0].output.entities[0].visualForms[0].existingVisualId, visualId);
  if (category === 'people') {
    assert.equal(first.results[0].output.entities[0].relationships[0].existingTargetEntityId, 'entity-master-original-id');
    assert.equal(first.results[0].output.entities[0].relationships[0].existingFactId, 'relation-kept');
    assert.equal(first.results[0].output.entities[0].identityFacts[0].qualification, '自称');
  }
  assert.equal(captured[0].readPages[0].entities[0].evidence[0].text, id, 'raw source text must never be rewritten even when it equals an ID');
  assert.deepEqual(await runHostEpisodeSession({ invocation, runTurn }), first);
  assert.equal(calls, 2);
  assert.equal(directory.entities[0].entityId, id);
});
