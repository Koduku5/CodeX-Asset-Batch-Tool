import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { assessNarrativeForms, validateNarrativeAssessment } from '../src/server/screenplay-pipeline/narrative-assessment.mjs';
import { buildNarrativeInput, runProjectNarrative, narrativeBinding } from '../src/server/screenplay-pipeline/narrative-project.mjs';
import { compareAssetImportance, emptyImportance, validateImportance, importanceWorkbookCells } from '../engine/scripts/lib/asset-importance.mjs';
import { createCurrentFormalAssetsDocument } from '../engine/scripts/lib/formal-assets-contract.mjs';
import { writeCurrentFormalAssets } from '../src/server/screenplay-pipeline/current-formal-assets.mjs';
import { readAssetImportance } from '../src/server/asset-importance-service.mjs';

const evidence = [
  { evidenceId: 'e1', text: '父亲交给她旧剑，剑柄刻有半月纹。', location: '第 1 集第 1 场' },
  { evidenceId: 'e2', text: '守卫认出剑柄半月纹，确认她是先王后人。', location: '第 2 集第 2 场' },
  { evidenceId: 'e3', text: '守卫放行，她进入王城。', location: '第 2 集第 3 场' }
];
const events = evidence.map((item, i) => ({ eventId: `event${i}`, summary: item.text, episodeIndex: i ? 2 : 1,
  entityIds: i === 2 ? [] : ['sword'], participants: [], evidenceIds: [item.evidenceId] }));
const forms = [{ formId: 'sword-form', name: '旧剑', evidenceIds: ['e1', 'e2'] }];
const base = { sourceFingerprint: 'a'.repeat(64), entityId: 'sword', forms, events, evidence,
  sceneDirectory: [{ sceneId: '2:3' }], readScenes: async () => [], directEvents: events.slice(0, 2) };
const output = (input = base) => ({ assessments: [{ formId: input.forms[0].formId, status: 'assessed', level: 'core',
  reason: '剑柄纹样揭示身份，使主角获准进入王城。', tags: ['身份／关系揭示'], focus: '半月纹保持可辨认且一致。', evidenceIds: input.evidence.map(e => e.evidenceId) }],
  links: input.events.length < 3 ? [] : [{ fromEventId: input.events[1].eventId, toEventId: input.events[2].eventId,
    type: 'cause', reason: '守卫确认身份后放行。', evidenceIds: input.events.slice(1).flatMap(e => e.evidenceIds) }], requestedSceneIds: [] });

function sourceFixture() {
  const text = '旧剑揭露身份。守卫放行。';
  const sourceSpan = { startByte: 0, endByte: Buffer.byteLength(text) };
  const quote = { sceneIndex: 1, sourceSpan, text };
  const document = { normalizedText: text, sourceFingerprint: 'a'.repeat(64),
    episodes: [{ episodeIndex: 1, scenes: [{ sceneIndex: 1, sourceSpan }] }] };
  const candidates = [{ candidateId: 'c1', proposedName: '旧剑', episodeIndex: 1,
    entity: { localId: 'local-sword' }, occurrenceFacts: [quote] }];
  const event = { eventId: 'event1', episodeIndex: 1, sourceFingerprint: document.sourceFingerprint,
    summary: '剑揭露身份', participants: [{ localId: 'local-sword', role: '揭露身份' }], evidence: [quote] };
  const candidateResults = [{ episodeIndex: 1, candidates, checkpoints: [{ narrativeEvents: [event,
    { ...event, eventId: 'event2', summary: '守卫放行', participants: [] }] }] }];
  const operations = [{ candidateIds: ['c1'], referenceCandidateId: 'c1', identityCandidateId: 'entity1' }];
  return { document, candidateResults, operations };
}

test('event index keeps participant roles and nameless consequences and rejects invalid source bindings', () => {
  const fixture = sourceFixture();
  const build = () => buildNarrativeInput(fixture.document, fixture.candidateResults, fixture.operations);
  assert.equal(build().events[0].participants[0].role, '揭露身份');
  assert.deepEqual(build().events[1].entityIds, []);
  const event = fixture.candidateResults[0].checkpoints[0].narrativeEvents[0];
  event.sourceFingerprint = 'b'.repeat(64);
  assert.throws(build, /来源/);
  event.sourceFingerprint = fixture.document.sourceFingerprint;
  event.evidence[0].text = '伪造原文';
  assert.throws(build, /原文/);
});

test('ambiguous identity mapping stays unlinked and repeated events are rejected', () => {
  const fixture = sourceFixture();
  fixture.candidateResults[0].candidates.push({ ...fixture.candidateResults[0].candidates[0], candidateId: 'c2' });
  fixture.operations.push({ candidateIds: ['c2'], referenceCandidateId: 'c2', identityCandidateId: 'entity2' });
  const build = () => buildNarrativeInput(fixture.document, fixture.candidateResults, fixture.operations);
  assert.deepEqual(build().events[0].entityIds, []);
  assert.equal(build().events[0].participants[0].entityId, null);
  assert.ok(build().forms.every((form) => form.identityPending));
  const events = fixture.candidateResults[0].checkpoints[0].narrativeEvents;
  events.push(events[0]);
  assert.throws(build, /重复/);
});

test('evidence shows the original scene heading rather than a global scene index', () => {
  const fixture = sourceFixture();
  fixture.document.episodes[0].scenes[0].sceneIndex = 7;
  fixture.document.episodes[0].scenes[0].originalLabel = '第1场 城门';
  fixture.candidateResults[0].candidates[0].occurrenceFacts[0].sceneIndex = 7;
  const input = buildNarrativeInput(fixture.document, fixture.candidateResults, fixture.operations);
  assert.equal([...input.evidence.values()][0].location, '第 1 集 · 第1场 城门');
});

test('same-source retry reuses successful pages and source changes invalidate assessments', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'importance-cache-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fixture = sourceFixture(); let calls = 0;
  fixture.document.episodes.push({ episodeIndex: 2, scenes: [] });
  const runTurn = async (input) => { calls++; return { assessments: input.forms.map((form) => ({
    formId: form.formId, status: 'assessed', level: 'important', reason: '旧剑揭露身份',
    tags: ['身份／关系揭示'], focus: '', evidenceIds: form.evidenceIds,
  })), links: [], requestedSceneIds: [] }; };
  const catalog = await runProjectNarrative({ ...fixture, projectRoot: root, runTurn });
  assert.deepEqual(catalog.coveredEpisodes, [1], 'do not claim coverage of episodes not yet extracted');
  await runProjectNarrative({ ...fixture, projectRoot: root, runTurn, retryFailed: true });
  assert.equal(calls, 1);
  fixture.document.sourceFingerprint = 'b'.repeat(64);
  fixture.candidateResults[0].checkpoints[0].narrativeEvents.forEach((event) => { event.sourceFingerprint = fixture.document.sourceFingerprint; });
  await runProjectNarrative({ ...fixture, projectRoot: root, runTurn });
  assert.equal(calls, 2);
});

test('editing the importance Markdown invalidates the catalog and page caches without a code version change', async t => {
  const root = await mkdtemp(join(tmpdir(), 'importance-editable-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sharedAssetsRoot = join(root, 'shared');
  await mkdir(join(sharedAssetsRoot, '剧本资产分析'), { recursive: true });
  const promptPath = join(sharedAssetsRoot, '剧本资产分析', '剧情重要性.md');
  await writeFile(promptPath, 'first rule\n');
  const calls = [];
  const options = { ...sourceFixture(), projectRoot: root, sharedAssetsRoot, runTurn: async input => {
    calls.push(input.prompt);
    return { assessments: input.forms.map(form => ({ formId: form.formId, status: 'assessed',
      level: input.prompt === 'first rule\n' ? 'important' : 'general', reason: '由本次规则评估',
      tags: [], focus: '', evidenceIds: form.evidenceIds })), links: [], requestedSceneIds: [] };
  } };
  const first = await runProjectNarrative(options);
  await runProjectNarrative(options);
  assert.deepEqual(calls, ['first rule\n']);
  await writeFile(promptPath, 'second rule\n');
  const second = await runProjectNarrative(options);
  assert.deepEqual(calls, ['first rule\n', 'second rule\n']);
  assert.notEqual(first.inputHash, second.inputHash);
  assert.equal(Object.values(second.assets)[0].importance.level, 'general');
});

test('one-off critical prop outranks a frequent background asset', () => {
  const rows = [
    { assetId: 'background', sourceOrder: 1, appearanceCount: 99, importance: { ...emptyImportance(), level: 'general' } },
    { assetId: 'sword', sourceOrder: 2, appearanceCount: 1, importance: { ...emptyImportance(), level: 'core' } }
  ];
  assert.equal(rows.sort(compareAssetImportance)[0].assetId, 'sword');
  assert.throws(() => validateImportance({ ...emptyImportance(), status: 'failed', level: 'general' }));
});

test('all four grades sort before unassessed regardless of frequency', () => {
  const rows = [null, 'minor', 'general', 'important', 'core'].map((level, index) => ({
    assetId: level ?? 'unknown', sourceOrder: index, appearanceCount: 100 - index,
    importance: level ? { ...emptyImportance(), status: 'assessed', level, reason: '原文作用' } : emptyImportance(),
  }));
  rows.forEach((row) => validateImportance(row.importance));
  assert.deepEqual(rows.sort(compareAssetImportance).map((row) => row.assetId),
    ['core', 'important', 'general', 'minor', 'unknown']);
  assert.equal(importanceWorkbookCells(rows[3].importance)[0], '次要');
  assert.throws(() => validateImportance({ ...emptyImportance(), status: 'failed', level: 'minor' }));
});

test('long complete plot is sent once without predetermined byte pagination', async () => {
  const pagedEvents = events.map((event) => ({ ...event, summary: '剧情目录'.repeat(5000) }));
  let calls = 0;
  const result = await assessNarrativeForms({ ...base, events: pagedEvents,
    runTurn: async (input) => {
      calls++; assert.deepEqual(input.events.map(event => event.summary), pagedEvents.map(event => event.summary));
      const level = 'minor';
      return { assessments: input.forms.map((form) => ({ formId: form.formId,
        status: level ? 'assessed' : 'needs_review', level, reason: level ? '只作陪衬。' : '此页无法确认。',
        tags: [], focus: '', evidenceIds: form.evidenceIds })), links: [], requestedSceneIds: [] };
    } });
  assert.equal(calls, 1);
  assert.equal(result.assessments[0].importance.level, 'minor');
  assert.equal(result.assessments[0].importance.status, 'assessed');
});

test('assessment follows a consequence without the asset name and caches verified receipts', async () => {
  const cache = new Map(); let calls = 0;
  const options = { ...base, runTurn: async (input) => { calls++; assert.ok(input.events.some((event) => !event.entityIds.length)); return output(input); },
    readCheckpoint: async (key) => cache.get(key), writeCheckpoint: async (key, value) => cache.set(key, value) };
  const result = await assessNarrativeForms(options);
  assert.equal(result.assessments[0].importance.level, 'core');
  assert.equal(result.assessments[0].importance.status, 'assessed');
  assert.equal(result.links[0].toEventId, 'event2');
  await assessNarrativeForms(options);
  assert.equal(calls, 1);
});

test('source validation rejects fabricated references, wrong forms, and one-sided causal links', () => {
  let receipt = output(); receipt.assessments[0].evidenceIds.push('invented');
  assert.throws(() => validateNarrativeAssessment(receipt, base));
  receipt = output(); receipt.assessments[0].formId = 'another-form';
  assert.throws(() => validateNarrativeAssessment(receipt, base));
  receipt = output(); receipt.links[0].evidenceIds = ['e2'];
  assert.throws(() => validateNarrativeAssessment(receipt, base));
  receipt = output(); receipt.assessments[0].evidenceIds = ['e3'];
  assert.throws(() => validateNarrativeAssessment(receipt, base));
});

test('failed calls remain unknown and cancellation is not converted to an assessment', async () => {
  let calls = 0;
  await assert.rejects(assessNarrativeForms({ ...base, runTurn: async () => { calls++; throw new Error('network down'); } }), { retriesExhausted: true });
  assert.equal(calls, 6);
  await assert.rejects(assessNarrativeForms({ ...base, assertActive: async () => { throw new Error('cancelled'); }, runTurn: output }), /cancelled/);
});

test('incomplete grades stop after six attempts without publishing a completed checkpoint', async () => {
  let calls = 0; const progress = [], cache = new Map();
  await assert.rejects(assessNarrativeForms({ ...base,
    readCheckpoint: async key => cache.get(key), writeCheckpoint: async (key, value) => cache.set(key, value),
    onProgress: value => progress.push(value), runTurn: async input => {
      calls++; const value = output(input);
      Object.assign(value.assessments[0], { status: 'needs_review', level: null, reason: '', evidenceIds: [] });
      return value;
    } }), { code: 'NARRATIVE_RETRIES_EXHAUSTED' });
  assert.equal(calls, 6);
  assert.ok(progress.every(value => value.state !== 'completed' && value.completedForms === 0));
  assert.ok([...cache.values()].every(value => !Object.hasOwn(value ?? {}, 'sceneIds')));
});

test('an unresolved supplemental scene request consumes the same failure budget and blocks completion', async () => {
  let calls = 0; const progress = [];
  await assert.rejects(assessNarrativeForms({ ...base, onProgress: value => progress.push(value),
    readScenes: async () => [evidence[2]], runTurn: async input => {
      calls++; assert.equal(input.assessmentPhase, calls === 1 ? 'initial' : 'after_context');
      return { ...output(input), requestedSceneIds: ['2:3'] };
    } }), { code: 'NARRATIVE_RETRIES_EXHAUSTED' });
  assert.equal(calls, 7, 'one successful supplement request plus six failed final assessments');
  assert.ok(progress.every(value => value.state !== 'completed'));
});

test('assets without extracted events still receive an evidenced assessment before publication', async t => {
  const root = await mkdtemp(join(tmpdir(), 'importance-no-events-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fixture = sourceFixture(); let calls = 0;
  fixture.candidateResults[0].checkpoints[0].narrativeEvents = [];
  const catalog = await runProjectNarrative({ ...fixture, projectRoot: root, runTurn: async input => {
    calls++; assert.deepEqual(input.events, []); assert.equal(input.forms.length, 1);
    return output(input);
  } });
  assert.equal(calls, 1);
  assert.equal(Object.values(catalog.assets)[0].importance.status, 'assessed');
  assert.ok(Object.values(catalog.assets)[0].evidenceIds.length);
});

test('requested original scenes are re-read, validated and retained on cached replay', async () => {
  let reads = 0; let calls = 0; const cache = new Map();
  const options = { ...base, evidence: evidence.slice(0, 2), events: events.slice(0, 2),
    readScenes: async () => { reads++; return [evidence[2]]; },
    runTurn: async input => {
      calls++; const value = output(input); value.links = [];
      if (calls === 1) { value.requestedSceneIds = ['2:3']; }
      return value;
    }, readCheckpoint: async (key) => cache.get(key), writeCheckpoint: async (key, value) => cache.set(key, value) };
  const result = await assessNarrativeForms(options);
  assert.equal(calls, 2); assert.ok(result.assessments[0].importance.evidenceLocations.includes(evidence[2].location));
  await assessNarrativeForms(options); assert.equal(calls, 2); assert.equal(reads, 2);
});

test('one entity can have distinct form grades without copying the climax rating', async () => {
  let calls = 0;
  const shapeForms = [{ formId: 'covered', evidenceIds: ['e1'] }, { formId: 'revealed', evidenceIds: ['e2'] }];
  const result = await assessNarrativeForms({ ...base, forms: shapeForms, runTurn: async (input) => {
    calls++; assert.equal(input.forms.length, 2);
    return { assessments: [
      { formId: input.forms[0].formId, status: 'assessed', level: 'general', reason: '此形态只作日常携带。', tags: [], focus: '', evidenceIds: input.forms[0].evidenceIds },
      { formId: input.forms[1].formId, status: 'assessed', level: 'core', reason: '纹样显露使守卫确认身份。', tags: ['身份／关系揭示'], focus: '半月纹保持可辨认。', evidenceIds: input.forms[1].evidenceIds },
    ], links: [], requestedSceneIds: [] };
  } });
  assert.equal(calls, 1);
  assert.deepEqual(result.assessments.map((item) => item.importance.level), ['general', 'core']);
});

test('equal grades use known episode counts then original order, never mutating identity', () => {
  const rows = [
    { assetId: 'missing', sourceOrder: 1, appearanceCount: null },
    { assetId: 'later', sourceOrder: 3, appearanceCount: 2 },
    { assetId: 'earlier', sourceOrder: 2, appearanceCount: 2 },
    { assetId: 'frequent', sourceOrder: 4, appearanceCount: 3 },
  ].map((item) => ({ ...item, importance: { ...emptyImportance(), status: 'assessed', level: 'important', reason: '依据' } }));
  assert.deepEqual([...rows].sort(compareAssetImportance).map((item) => item.assetId), ['frequent', 'earlier', 'later', 'missing']);
  assert.deepEqual(rows.map((item) => item.sourceOrder), [1, 3, 2, 4]);
});

for (const grade of ['core', 'minor']) test(`current formal asset roundtrip preserves and filters ${grade}`, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'importance-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'cache', 'screenplay'), { recursive: true });
  const asset = { assetId: 'PROP-001-EP1', assetName: '旧剑', category: 'props', scriptSetting: '旧剑',
    productionNotes: '剑柄半月纹。', appearanceCount: 1, sourceOrder: 1,
    importance: { ...emptyImportance(), source: 'external', status: 'assessed', level: grade, reason: '外部表标记' } };
  assert.deepEqual(createCurrentFormalAssetsDocument([asset]).assets[0].importance, asset.importance);
  await writeCurrentFormalAssets(root, { expectedSha256: null, operationId: 'initial', assets: [asset] });
  const after = await readAssetImportance(root, { level: grade });
  assert.equal(after.assets.length, 1);
  assert.equal((await readAssetImportance(root, { level: 'general' })).assets.length, 0);
  assert.equal(after.assets[0].importance.reason, '外部表标记');
});
