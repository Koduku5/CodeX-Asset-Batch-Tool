import test from 'node:test';
import assert from 'node:assert/strict';
import { buildNarrativeInput } from '../src/server/screenplay-pipeline/narrative-project.mjs';
import { assessNarrativeForms } from '../src/server/screenplay-pipeline/narrative-assessment.mjs';
import { coverageAnswerFixture, resolutionAnswerFixture } from './fixtures/screenplay-resolution.mjs';
import { buildRelatedMatchTasks, runParallelAssetMatching } from '../src/server/screenplay-pipeline/parallel-asset-matching.mjs';
import { packCandidateEvidence, readEvidenceContext } from '../src/server/screenplay-pipeline/key-evidence.mjs';
import { workbenchEvidence } from '../src/server/production-workbench-evidence.mjs';

const longScript = () => {
  const document = { sourceFingerprint: 'a'.repeat(64), normalizedText: '', episodes: [] };
  const candidates = []; const results = []; let offset = 0;
  for (let ep = 1; ep <= 30; ep++) {
    const scenes = []; const facts = [];
    for (let scene = 1; scene <= 5; scene++) {
      const text = `第${ep}集第${scene}场，小明整理好灰色外套。${'他在房间内走动，检查门窗后停下，继续思考今天发生的事。'.repeat(6)}\n`;
      const sourceSpan = { startByte: offset, endByte: offset + Buffer.byteLength(text) };
      offset = sourceSpan.endByte; document.normalizedText += text;
      scenes.push({ sceneIndex: scene, sourceSpan, originalLabel: `第${scene}场` });
      facts.push({ sceneIndex: scene, sourceSpan, text });
    }
    document.episodes.push({ episodeIndex: ep, scenes });
    const candidate = { candidateId: `C-${ep}`, episodeIndex: ep, category: 'characters',
      sourceFingerprint: document.sourceFingerprint, proposedName: '小明（灰衣）', scriptSetting: '灰色外套',
      entity: { localId: `E-${ep}`, name: '小明', aliases: [], evidence: [facts[0]] },
      keyEvidence: [facts[0]], occurrenceFacts: facts };
    candidates.push(candidate);
    results.push({ episodeIndex: ep, candidates: [candidate], checkpoints: [{ category: 'narrative',
      narrativeEvents: facts.map((fact, index) => ({ eventId: `EVENT-${ep}-${index}`, episodeIndex: ep,
        sourceFingerprint: document.sourceFingerprint, summary: '小明检查房屋',
        participants: [{ name: '小明', role: '检查房屋', evidence: [fact] }], evidence: [fact] })) }] });
  }
  const operation = { type: 'group', category: 'characters', identityCandidateId: 'C-1',
    candidateIds: candidates.map((candidate) => candidate.candidateId), referenceCandidateId: 'C-1',
    entityId: '', visualId: '', visualVersion: 0, decision: 'new', reviewReasons: [] };
  return { document, candidates, results, operation };
};

test('long-series appearances stay complete while matching and importance carry only selected evidence', async () => {
  const { document, candidates, results, operation } = longScript();
  const original = structuredClone(candidates);
  const tasks = buildRelatedMatchTasks(candidates);
  assert.equal(tasks.length, 1);
  let matches = 0;
  const matching = await runParallelAssetMatching({ invocation: { episodeCandidateResults: results,
    sourceFingerprint: document.sourceFingerprint, inputFingerprint: 'input', rules: { fingerprint: 'rules' } },
  document, runTurn: async (input) => {
    if (input.phase === 'association_coverage') return coverageAnswerFixture(input);
    matches++;
    const part = input.cases[0];
    assert.equal(part.narrativeEvents.length, 30);
    assert.ok(part.narrativeEvents.every((event, index) => event.evidenceIds.some((id) =>
      input.texts[input.evidence[id].textId] === candidates[index].keyEvidence[0].text)));
    return resolutionAnswerFixture(input, () => ({ operations: [{ ...operation, inputFingerprint: input.inputFingerprint, rulesFingerprint: input.rulesFingerprint }] }));
  } });
  assert.equal(matches, 1);
  assert.equal(matching.metrics.pendingCount, 0);
  const data = buildNarrativeInput(document, results, [operation]);
  assert.equal(data.forms[0].evidenceIds.length, 150, 'importance retains direct evidence from every occurrence');
  assert.equal(data.events.length, 150);
  const assessedEvents = new Set();
  let distantEventsCompared = false;
  let assessments = 0;
  const assessed = await assessNarrativeForms({ ...data, evidence: [...data.evidence.values()],
    sourceFingerprint: document.sourceFingerprint, entityId: 'C-1', runTurn: async (input) => {
      assessments++;
      input.events.forEach((event) => assessedEvents.add(event.eventId));
      const comparedEpisodes = new Set(input.events.map(event => event.episodeIndex));
      distantEventsCompared ||= comparedEpisodes.has(1) && comparedEpisodes.has(30);
      return { assessments: input.forms.map((form) => ({ formId: form.formId, status: 'assessed',
        level: 'general', reason: '原文支持日常行动', tags: [], focus: '', evidenceIds: [form.evidenceIds[0]] })),
      links: [], requestedSceneIds: [] };
    } });
  assert.ok(assessments > 0);
  assert.equal(assessed.assessments[0].importance.status, 'assessed');
  assert.deepEqual(assessed.failures, []);
  assert.equal(assessedEvents.size, 150, 'importance must still receive every narrative event');
  assert.ok(distantEventsCompared, 'early setup and late consequence must share a valid comparison request');
  assert.equal(Object.keys(packCandidateEvidence(candidates).evidence).length, 150, 'durable series evidence keeps all occurrences');
  const display = workbenchEvidence({ asset: { candidateIds: operation.candidateIds }, candidates, document, catalog: null });
  assert.equal(display.occurrences.length, 150);
  assert.equal(readEvidenceContext({ document, episodeIndex: 30, sceneIndex: 5 }).text, candidates.at(-1).occurrenceFacts[4].text);
  assert.equal((await data.readScenes(['30:5']))[0].text, candidates.at(-1).occurrenceFacts[4].text);
  assert.deepEqual(candidates, original, 'neither model projection may rewrite stored appearance facts');
});

test('workbench shows visual key evidence separately from actual appearances and rejects altered quotations', () => {
  const { document, candidates } = longScript();
  const original = candidates[0];
  const visualQuote = original.occurrenceFacts[1];
  const candidate = { ...original, keyEvidence: [visualQuote, original.entity.evidence[0]],
    occurrenceFacts: [original.occurrenceFacts[0], original.occurrenceFacts[2]] };
  const args = { asset: { candidateIds: [candidate.candidateId] }, candidates: [candidate], document, catalog: null };
  const display = workbenchEvidence(args);
  assert.equal(display.scriptEvidence.length, 2, 'entity and visual quotations are combined without duplicates');
  assert.ok(display.scriptEvidence.some((quote) => quote.text === visualQuote.text));
  assert.equal(display.occurrences.length, 2);
  assert.ok(display.occurrences.every((quote) => quote.text !== visualQuote.text));
  const altered = workbenchEvidence({ ...args,
    candidates: [{ ...candidate, keyEvidence: [{ ...visualQuote, text: '不属于原文的造型设定' }] }] });
  assert.equal(altered.scriptEvidence.length, 1);
  assert.equal(altered.scriptEvidence[0].text, candidate.entity.evidence[0].text);
});

test('matching retains participant-only identity context and excludes name-only ordinary events', () => {
  const { candidates } = longScript();
  const candidate = candidates[0];
  const event = { eventId: 'participant-context', episodeIndex: 1, sourceFingerprint: candidate.sourceFingerprint,
    summary: '身份相关上下文', evidence: [candidate.occurrenceFacts[4]],
    participants: [{ name: '另一称呼', role: '提供身份信息', evidence: [candidate.keyEvidence[0]] }] };
  const ordinary = { ...event, eventId: 'name-only', participants: [
    { name: '小明', role: '普通行动', evidence: [candidate.occurrenceFacts[4]] }] };
  const wrongSource = { ...event, eventId: 'wrong-source', sourceFingerprint: 'b'.repeat(64) };
  const input = buildRelatedMatchTasks([candidate], null, [event, ordinary, wrongSource])[0].input;
  assert.deepEqual(input.narrativeEvents.map((item) => item.eventId), ['participant-context']);
  const participant = input.narrativeEvents[0].participants[0];
  assert.equal(input.texts[input.evidence[participant.evidenceIds[0]].textId], candidate.keyEvidence[0].text);
});
