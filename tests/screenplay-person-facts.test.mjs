import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareScreenplaySource } from '../src/server/screenplay-pipeline/source-document.mjs';
import { extractEpisodeCandidates } from '../src/server/screenplay-pipeline/episode-candidate-extraction.mjs';
import { readEpisodeCandidateResult } from '../src/server/screenplay-pipeline/episode-candidate-store.mjs';
import { projectWorkbenchPersonFacts } from '../src/server/production-workbench-person-facts.mjs';
import { buildAssociationDirectory } from '../src/server/screenplay-pipeline/resolution-plan.mjs';
import { canonicalPersonFacts } from '../src/server/screenplay-pipeline/person-facts.mjs';
import { nativeSessionFixture } from './fixtures/screenplay-native-session.mjs';

const role = '周岚是本届学生会长。';
const relation = '陈女士是周岚的母亲。';
const unconfirmed = '周岚自称是小雨的女友，但陈女士并未确认。';
const q = text => ({ sceneIndex: 1, text });

test('person facts survive native extraction and persisted source validation; review ownership resolves directed targets', async t => {
  const projectRoot = await mkdtemp(join(tmpdir(), 'ka-person-facts-'));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  const { document: source } = await prepareScreenplaySource({ projectId: 'facts', filename: 'facts.txt',
    buffer: Buffer.from(`第1集\n第1场 学校\n${role}\n${relation}\n${unconfirmed}`), createdAt: '2026-09-09T00:00:00.000Z', extractDocxText: async () => '' });
  const document = { ...source, phase: 'frozen' };
  const person = (name, text, facts) => ({ name, category: 'characters', subjectKind: 'individual', aliases: [], evidence: [],
    identityFacts: [], relationships: [], ...facts,
    visualForms: [{ proposedName: name, scriptSetting: text, scriptSettingEvidence: [q(text)], visualDescription: '', evidence: [], occurrenceFacts: [q(text)] }] });
  await extractEpisodeCandidates({ projectRoot, document, episodeIndex: 1, operationId: 'person-facts',
    runEpisodeSession: nativeSessionFixture(task => task.category === 'narrative' ? { narrativeEvents: [] }
      : { entities: task.category === 'people' ? [
        person('周岚', role, { identityFacts: [{ statement: '学生会长', qualification: '本届', evidence: [q(role)] }],
          relationships: [{ targetName: '小雨', targetEntityIndex: null, relation: '女友', qualification: '自称，未获确认', evidence: [q(unconfirmed)] }] }),
        person('陈女士', relation, { relationships: [{ targetName: '周岚', targetEntityIndex: 1, relation: '母亲', qualification: '', evidence: [q(relation)] }] })
      ] : [] }) });
  const saved = await readEpisodeCandidateResult(projectRoot, 1, document);
  assert.ok(saved, 'all person facts must pass the durable candidate contract');
  const candidates = saved.candidates;
  const daughter = candidates.find(c => c.entity.name === '周岚');
  const mother = candidates.find(c => c.entity.name === '陈女士');
  assert.equal(mother.entity.relationships[0].targetLocalId, daughter.entity.localId);
  const rows = candidates.map(c => ({ entityId: c.entity.name, candidateIds: [c.candidateId], identity: { decision: 'new' } }));
  const projected = projectWorkbenchPersonFacts(rows, candidates, document);
  assert.equal(projected.find(a => a.entityId === '陈女士').relationships[0].targetEntityId, '周岚');
  const facts = projected.find(a => a.entityId === '周岚');
  assert.deepEqual(facts.identityFacts.map(f => [f.statement, f.qualification]), [['学生会长', '本届']]);
  assert.equal(facts.identityFacts[0].evidence[0].text, role);
  assert.equal(facts.relationships[0].targetEntityId, null);
  assert.equal(facts.relationships[0].qualification, '自称，未获确认');
  assert.equal(facts.relationships[0].evidence[0].text, unconfirmed);
  assert.deepEqual(daughter.entity.aliases, []);
  const remapped = rows.map(a => a.entityId === '周岚' ? { ...a, entityId: '归并后的实体' } : a);
  assert.equal(projectWorkbenchPersonFacts(remapped, candidates, document).find(a => a.entityId === '陈女士').relationships[0].targetEntityId, '归并后的实体');
  const pending = rows.map(a => a.entityId === '周岚' ? { ...a, identity: { decision: 'pending' } } : a);
  assert.equal(projectWorkbenchPersonFacts(pending, candidates, document).find(a => a.entityId === '陈女士').relationships[0].targetEntityId, null);
  const coverage = buildAssociationDirectory(candidates);
  assert.ok(coverage.clues.some(c => c.text === relation));
  assert.ok(coverage.clues.some(c => c.text === unconfirmed));
  const invalid = structuredClone(candidates);
  invalid.find(c => c.entity.name === '周岚').entity.identityFacts[0].evidence[0].text = '无原文支持';
  assert.deepEqual(projectWorkbenchPersonFacts(rows, invalid, document).find(a => a.entityId === '周岚').identityFacts, []);
  assert.deepEqual(projectWorkbenchPersonFacts(rows, candidates, document, '来源失效')[0].relationships, []);
  assert.equal(projectWorkbenchPersonFacts(rows.map(row => ({ ...row, evidenceUnavailableReason: '重要性已过期' })), candidates, document)
    .find(row => row.entityId === '周岚').identityFacts.length, 1);
});

test('local relationship links reject invented targets and self-links without inferring identities from names', () => {
  const entities = [{ name: '甲', category: 'characters' }, { name: '乙', category: 'characters' }];
  for (const targetEntityIndex of [1, 3]) assert.throws(() => canonicalPersonFacts({ index: 0, episodeIndex: 1, entities, locate: q => q,
    entity: { identityFacts: [], relationships: [{ targetName: '乙', targetEntityIndex, relation: '母亲', qualification: '', evidence: [q(relation)] }] } }),
  { code: 'EPISODE_PERSON_FACT_INVALID' });
  assert.deepEqual(projectWorkbenchPersonFacts([{ entityId: 'legacy', candidateIds: [] }], [], null)[0].identityFacts, []);
});
