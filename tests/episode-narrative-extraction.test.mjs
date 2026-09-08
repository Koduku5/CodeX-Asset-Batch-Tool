import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Ajv2020 from 'ajv/dist/2020.js';
import { prepareScreenplaySource } from '../src/server/screenplay-pipeline/source-document.mjs';
import { extractEpisodeCandidates } from '../src/server/screenplay-pipeline/episode-candidate-extraction.mjs';
import { readEpisodeCandidateResult, writeEpisodeCandidateResult } from '../src/server/screenplay-pipeline/episode-candidate-store.mjs';
import { createEpisodeExtractionState, readEpisodeExtractionState, writeEpisodeExtractionState } from '../src/server/screenplay-pipeline/episode-extraction-state.mjs';
import { episodeCandidateOutputSchema } from '../src/server/screenplay-pipeline/episode-candidate-schema.mjs';
import { canonicalEpisodeNarrative } from '../src/server/screenplay-pipeline/episode-narrative.mjs';
import { buildNarrativeInput } from '../src/server/screenplay-pipeline/narrative-project.mjs';
import { buildRelatedMatchTasks, runParallelAssetMatching } from '../src/server/screenplay-pipeline/parallel-asset-matching.mjs';
import { assessNarrativeEntity } from '../src/server/screenplay-pipeline/narrative-assessment.mjs';

const first = '黑帽子穿着黑色外套，把一把铁钥匙放在桌上。';
const second = '黑帽子仍穿黑色外套，离开房间。';
const reveal = '黑帽子摘下帽子：“我就是小明。”';
const payoff = '门锁终于打开，所有人获救。';
const script = `第一集\n第1场 房间\n${first}\n第2场 走廊\n${second}\n第二集\n第1场 门前\n${reveal}\n第2场 出口\n${payoff}`;
const fixture = async (t) => {
  const projectRoot = await mkdtemp(join(tmpdir(), 'ka-narrative-split-'));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  const { document } = await prepareScreenplaySource({ projectId: 'narrative-split', filename: '剧本.txt',
    buffer: Buffer.from(script), extractDocxText: async () => '', createdAt: '2026-09-08T00:00:00.000Z' });
  return { projectRoot, document: { ...document, phase: 'frozen' }, episodeIndex: 1, operationId: 'split-one' };
};
const answer = (input) => {
  const base = { episodeIndex: input.episodeIndex, category: input.category, sourceFingerprint: input.sourceFingerprint };
  const scene = input.episode.scenes[0].sceneIndex;
  const quote = { sceneIndex: scene, text: input.episodeIndex === 1 ? first : reveal };
  const events = input.episodeIndex === 1
    ? [{ summary: '留下铁钥匙', participants: [{ name: '黑帽子', role: '放下钥匙', evidence: [quote] }], evidence: [quote] }]
    : [{ summary: '揭露小明身份', participants: [{ name: '黑帽子', role: '自述身份', evidence: [quote] }], evidence: [quote] },
      { summary: '众人获救', participants: [], evidence: [{ sceneIndex: input.episode.scenes[1].sceneIndex, text: payoff }] }];
  if (input.category === 'narrative') return { ...base, narrativeEvents: events };
  const v8 = input.schemaId.endsWith('/v8');
  return { ...base, ...(input.outputSchema.properties.narrativeEvents ? { narrativeEvents: [] } : {}),
    entities: input.category === 'characters' ? [{ name: input.episodeIndex === 1 ? '黑帽子' : '小明',
      aliases: [], evidence: [quote], visualForms: [{ proposedName: '黑色外套', scriptSetting: '', evidence: [quote],
        ...(v8 ? { occurrenceFacts: input.episodeIndex === 1
          ? [quote, { sceneIndex: input.episode.scenes[1].sceneIndex, text: second }] : [quote] } : {}) }] }] : [] };
};
const run = (handler = async () => {}) => async (input) => {
  const identity = { threadId: `thread-${input.episodeIndex}-${input.category}-${input.attempt}`, turnId: `turn-${input.attempt}` };
  await input.recordAttemptIdentity(identity);
  await handler(input, identity);
  return { ...identity, output: answer(input), toolCalls: [] };
};

test('ordinary narrative conversations do not force unrelated characters into one overflowing comparison', async () => {
  const candidates = Array.from({ length: 40 }, (_, index) => {
    const name = `角色${String(index).padStart(3, '0')}`;
    const quote = { sceneIndex: index + 1, sourceSpan: { startByte: index * 2000, endByte: index * 2000 + 1000 },
      text: `${name}：${'身穿灰色长袍，腰上系着一根旧皮带。'.repeat(18)}` };
    return { candidateId: `C-${index}`, category: 'characters', episodeIndex: 1, sourceFingerprint: 'a'.repeat(64),
      entity: { localId: `E-${index}`, name, aliases: [], evidence: [quote] },
      proposedName: `${name}（常服）`, scriptSetting: quote.text, keyEvidence: [quote], occurrenceFacts: [quote] };
  });
  const events = candidates.slice(1).map((candidate, index) => ({
    eventId: `event-${index}`, episodeIndex: 1, sourceFingerprint: 'a'.repeat(64), summary: '两人交谈', participants: [],
    evidence: [{ sceneIndex: index + 1, sourceSpan: { startByte: index * 2000, endByte: index * 2000 + 1000 },
      text: `${candidates[index].entity.name}与${candidate.entity.name}交谈，各自讨论自己的安排。` }]
  }));
  const tasks = buildRelatedMatchTasks(candidates, null, 64000, events);
  assert.ok(tasks.length > 1);
  assert.ok(tasks.every((task) => !task.overflow));
  assert.equal(new Set(tasks.flatMap((task) => task.input.narrativeEvents.map((event) => event.eventId))).size, events.length);
  let calls = 0;
  const result = await runParallelAssetMatching({ invocation: { sourceFingerprint: 'a'.repeat(64),
    inputFingerprint: 'input', rules: { fingerprint: 'rules' },
    episodeCandidateResults: [{ candidates, checkpoints: [{ category: 'narrative', narrativeEvents: events }] }]
  }, runTurn: async (input) => {
    calls++;
    return { operations: input.candidates.map((candidate) => ({
      type: 'group', category: 'characters', candidateIds: [candidate.candidateId],
      referenceCandidateId: candidate.candidateId, identityCandidateId: candidate.candidateId,
      entityId: '', visualId: '', visualVersion: 0, decision: 'new', reviewReasons: [],
      inputFingerprint: input.inputFingerprint, rulesFingerprint: input.rulesFingerprint
    })) };
  } });
  assert.equal(calls, tasks.length);
  assert.equal(result.metrics.pendingCount, 0);
  assert.equal(result.operations.length, candidates.length);
});

test('one episode runs five asset tasks and one independent narrative concurrently, retaining repeated appearances', async (t) => {
  const args = await fixture(t);
  const started = new Set(); let release; const gate = new Promise((resolve) => { release = resolve; });
  const turn = run(async (input) => { started.add(input.category); if (started.size === 6) release(); await gate; });
  let sessions = 0;
  const result = await extractEpisodeCandidates({ ...args, runCategoryTurn: turn,
    runEpisodeSession: async (input) => { sessions++; return input.runCategoryTurns(turn); } });
  assert.equal(sessions, 1);
  assert.equal(started.size, 6);
  assert.equal(result.checkpoints.length, 6);
  assert.equal(result.candidates.length, 1, 'repeated appearance is not another visual');
  assert.equal(result.candidates[0].occurrenceFacts.length, 2);
  assert.equal(result.candidates[0].keyEvidence.length, 1);
  assert.ok(result.checkpoints.slice(0, 5).every((row) => !Object.hasOwn(row, 'narrativeEvents')));
  assert.equal(result.checkpoints[5].narrativeEvents.length, 1);
  assert.deepEqual(await readEpisodeCandidateResult(args.projectRoot, 1, args.document), result);
  await extractEpisodeCandidates({ ...args, runCategoryTurn: () => assert.fail('must reuse successful episode') });
});

test('pending identity comparison can fetch appearances omitted from its fixed key evidence', async (t) => {
  const args = await fixture(t);
  const result = await extractEpisodeCandidates({ ...args, runCategoryTurn: run() });
  let calls = 0;
  const matched = await runParallelAssetMatching({ invocation: { episodeCandidateResults: [result],
    sourceFingerprint: args.document.sourceFingerprint, inputFingerprint: 'input', rules: { fingerprint: 'rules' } },
  document: args.document, runTurn: async (input) => {
    calls++;
    if (calls === 1) assert.ok(!Object.values(input.texts).includes(second));
    else assert.ok(input.additionalContext.some((scene) => scene.text.includes(second)));
    const id = input.candidates[0].candidateId;
    return { operations: [{ type: 'group', category: 'characters', candidateIds: [id],
      referenceCandidateId: id, identityCandidateId: id, entityId: '', visualId: '', visualVersion: 0,
      decision: calls === 1 ? 'pending' : 'new', reviewReasons: calls === 1 ? ['identity'] : [],
      inputFingerprint: input.inputFingerprint, rulesFingerprint: input.rulesFingerprint }] };
  } });
  assert.equal(calls, 2);
  assert.equal(matched.metrics.pendingCount, 0);
});

test('unknown narrative outcome resumes its exact turn without rerunning five successful siblings', async (t) => {
  const args = await fixture(t); let narrativeInput; let narrativeIdentity; let calls = 0;
  const firstRun = run(async (input, identity) => {
    calls++;
    if (input.category === 'narrative') {
      narrativeInput = input; narrativeIdentity = identity;
      throw Object.assign(new Error('connection interrupted'), identity, { outcomeUnknown: true });
    }
  });
  const pending = await extractEpisodeCandidates({ ...args, runCategoryTurn: firstRun });
  assert.equal(pending.status, 'reconciling_outcome');
  assert.equal(await readEpisodeCandidateResult(args.projectRoot, 1, args.document), null);
  const recovered = await extractEpisodeCandidates({ ...args, recoverOnly: true,
    runCategoryTurn: () => assert.fail('unknown outcome must not be retried'),
    reconcileCategoryTurn: async (input) => {
      assert.equal(input.category, 'narrative');
      assert.equal(input.threadId, narrativeIdentity.threadId);
      return { ...narrativeIdentity, status: 'succeeded', output: answer(narrativeInput), toolCalls: [] };
    } });
  assert.equal(calls, 6);
  assert.equal(recovered.status, 'succeeded');
});

test('failed narrative exhausts bounded retries and cannot publish a partial successful episode', async (t) => {
  const args = await fixture(t); let narrativeCalls = 0; let assetCalls = 0;
  const result = await extractEpisodeCandidates({ ...args, runCategoryTurn: run(async (input, identity) => {
    if (input.category === 'narrative') {
      narrativeCalls++;
      throw Object.assign(new Error('model failure'), identity);
    }
    assetCalls++;
  }) });
  assert.equal(result.status, 'waiting_user_disposition');
  assert.equal(narrativeCalls, 3);
  assert.equal(assetCalls, 5);
  assert.equal(await readEpisodeCandidateResult(args.projectRoot, 1, args.document), null);
});

test('unfinished mixed-contract tasks require fresh analysis without starting old model work', async (t) => {
  const args = await fixture(t);
  await writeEpisodeExtractionState(args.projectRoot, createEpisodeExtractionState({
    ...args, schemaVersion: 7
  }), args.document);
  await assert.rejects(() => extractEpisodeCandidates({ ...args,
    runCategoryTurn: () => assert.fail('obsolete unfinished tasks must not run')
  }), { code: 'EPISODE_EXTRACTION_RESTART_REQUIRED' });
});

test('published episode recovers after interruption before aggregate journal commit without repeating model work', async (t) => {
  const args = await fixture(t);
  await assert.rejects(() => extractEpisodeCandidates({ ...args, runCategoryTurn: run(),
    commit: async (operation) => {
      const value = await operation();
      if (value.status === 'succeeded' && !value.categories) throw new Error('after immutable publication');
      return value;
    }
  }), /after immutable publication/);
  const before = await readEpisodeExtractionState(args.projectRoot, 1, args.document);
  assert.ok(before.categories.every((entry) => entry.status === 'succeeded'));
  assert.equal(before.checkpoints.length, 0, 'publication crash leaves aggregate fields uncommitted');
  const saved = await readEpisodeCandidateResult(args.projectRoot, 1, args.document);
  const recovered = await extractEpisodeCandidates({ ...args,
    runCategoryTurn: () => assert.fail('all six model results are already durable') });
  assert.deepEqual(recovered, saved);
  const after = await readEpisodeExtractionState(args.projectRoot, 1, args.document);
  assert.equal(after.status, 'succeeded');
  assert.deepEqual(after.checkpoints, saved.checkpoints);
  assert.deepEqual(after.candidates, saved.candidates);
});

test('split outputs reject missing occurrences, mixed narrative responsibilities and forged participant evidence', async (t) => {
  const args = await fixture(t);
  const input = { episodeIndex: 1, category: 'characters', sourceFingerprint: args.document.sourceFingerprint,
    episode: args.document.episodes[0], schemaId: '/v8',
    outputSchema: episodeCandidateOutputSchema({ episodeIndex: 1, category: 'characters', sourceFingerprint: args.document.sourceFingerprint, version: 8 }) };
  const validate = new Ajv2020({ strict: true }).compile(input.outputSchema);
  const value = answer(input); assert.equal(validate(value), true);
  value.narrativeEvents = []; assert.equal(validate(value), false);
  delete value.narrativeEvents; delete value.entities[0].visualForms[0].occurrenceFacts;
  assert.equal(validate(value), false);
  const narrative = answer({ ...input, category: 'narrative' });
  narrative.narrativeEvents[0].participants[0].evidence[0].text = '原文不存在';
  assert.throws(() => canonicalEpisodeNarrative({ output: narrative, episode: input.episode, document: args.document }), /定位|找不到/);
  const result = await extractEpisodeCandidates({ ...args, runCategoryTurn: run() });
  result.checkpoints[5].narrativeEvents[0].participants[0].evidence[0].text = '篡改持久证据';
  await assert.rejects(() => writeEpisodeCandidateResult(args.projectRoot, result, args.document), /checkpoint/);
});

test('late independent events reach identity comparison and importance, including consequences without a participant', async (t) => {
  const args = await fixture(t);
  const firstResult = await extractEpisodeCandidates({ ...args, runCategoryTurn: run() });
  const laterResult = await extractEpisodeCandidates({ ...args, episodeIndex: 2, operationId: 'split-two', runCategoryTurn: run() });
  const results = [firstResult, laterResult]; const evidenceSeen = [];
  const invocation = { episodeCandidateResults: results, sourceFingerprint: args.document.sourceFingerprint,
    inputFingerprint: 'input', rules: { fingerprint: 'rules' } };
  const matched = await runParallelAssetMatching({ invocation, document: args.document, runTurn: async (input) => {
    evidenceSeen.push(...(input.narrativeEvents ?? []).flatMap((event) =>
      event.evidenceIds.map((id) => input.texts[input.evidence[id].textId])));
    assert.equal(input.candidates[0].evidenceIds.length, 1);
    assert.equal(Object.hasOwn(input.candidates[0], 'occurrenceEvidenceIds'), false);
    const ids = input.candidates.map((row) => row.candidateId);
    return { operations: [{ type: 'group', category: 'characters', candidateIds: ids,
      referenceCandidateId: ids[0], identityCandidateId: ids[0], entityId: '', visualId: '', visualVersion: 0,
      decision: 'new', reviewReasons: [], inputFingerprint: input.inputFingerprint, rulesFingerprint: input.rulesFingerprint }] };
  } });
  assert.ok(evidenceSeen.includes(reveal));
  const input = buildNarrativeInput(args.document, results, matched.operations);
  assert.equal(input.events.length, 3);
  assert.equal(input.events[0].participants[0].entityId, null, 'name/span retrieval is not confirmed identity');
  assert.ok(input.events[0].possibleEntityIds.length);
  const consequence = input.events.find((event) => event.summary === '众人获救');
  assert.deepEqual(consequence.participants, []);
  let sawConsequence = false;
  await assessNarrativeEntity({ ...input, evidence: [...input.evidence.values()],
    sourceFingerprint: args.document.sourceFingerprint, entityId: input.forms[0].entityId,
    runTurn: async (payload) => {
      sawConsequence ||= payload.events.some((event) => event.eventId === consequence.eventId);
      return { assessments: payload.forms.map((form) => ({ formId: form.formId, status: 'assessed',
        level: 'important', reason: '原文揭露身份', tags: [], focus: '', evidenceIds: form.evidenceIds })),
        links: [], requestedSceneIds: [] };
    } });
  assert.equal(sawConsequence, true);
});
