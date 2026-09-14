import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalCandidates } from '../src/server/screenplay-pipeline/episode-category-turn.mjs';
import { directoryVisualObservations } from '../src/server/screenplay-pipeline/directory-visual-scope.mjs';
import { prepareScreenplaySource } from '../src/server/screenplay-pipeline/source-document.mjs';

test('ambiguous source quotes identify all affected fields for local repair without choosing an occurrence', async () => {
  const { document } = await prepareScreenplaySource({ projectId: 'ambiguous', filename: 'ambiguous.txt',
    buffer: Buffer.from('第1集\n1-1 日 外 荒原\n甲走过雪地。乙停在雪地。'), createdAt: new Date().toISOString(), extractDocxText: async () => '' });
  const bad = { sceneIndex: 1, text: '雪地' };
  const output = { entities: [{name:'荒原',category:'scenes',aliases:[],evidence:[],identityFacts:[],relationships:[],visualForms:[{
    proposedName:'荒原',scriptSetting:'雪地',scriptSettingEvidence:[bad],visualDescription:'雪地',evidence:[bad],
    occurrenceFacts:[bad],visualScope:{basis:'observation',appliesTo:[bad],temporaryStates:[]}
  }]}] };
  const original = structuredClone(output);
  assert.throws(() => canonicalCandidates({output,category:'scene_props',episode:document.episodes[0],document}), error => {
    assert.equal(error.code, 'EPISODE_CANDIDATE_OCCURRENCE_FACT_INVALID');
    assert.deepEqual(new Set(error.repairPaths), new Set(['scriptSettingEvidence','evidence','occurrenceFacts','visualScope'].map(f=>`/entities/0/visualForms/0/${f}`)));
    assert.match(error.message, /荒原/u);
    assert.match(error.message, /定位不唯一/u);
    return true;
  });
  assert.deepEqual(output, original);
});

test('evidence failure reports every affected asset and field in one response', async () => {
  const { document } = await prepareScreenplaySource({ projectId: 'diagnostics', filename: 'diagnostics.txt',
    buffer: Buffer.from('第1集\n1-1 日 内 大厅\n甲穿蓝衣。乙穿红衣。'), createdAt: new Date().toISOString(), extractDocxText: async () => '' });
  const output = { entities: ['甲', '乙'].map((name, i) => ({ name, category: 'characters', aliases: [], evidence: [], identityFacts: [], relationships: [],
    visualForms: [{ proposedName: '常服', scriptSetting: '', scriptSettingEvidence: [], visualDescription: i ? '红衣' : '蓝衣', evidence: [], occurrenceFacts: [] }] })) };
  assert.throws(() => canonicalCandidates({ output, category: 'people', episode: document.episodes[0], document }), error => {
    assert.equal(error.code, 'EPISODE_CANDIDATE_SCRIPT_SETTING_INVALID');
    assert.match(error.message, /甲.*visualDescription/u);
    assert.match(error.message, /乙.*visualDescription/u);
    assert.match(error.message, /蓝衣/u);
    return true;
  });
});

test('scope failure identifies asset, field and unmatched scene quote', () => {
  assert.throws(() => directoryVisualObservations({ entity: { name: '网吧' }, proposedName: '内景', occurrenceFacts: [],
    visualScope: { basis: 'recollection', appliesTo: [{ sceneIndex: 2, text: '陆沉摘下耳机。', sourceSpan: { startByte: 0, endByte: 20 } }], temporaryStates: [] } }),
  error => /网吧/u.test(error.message) && /appliesTo/u.test(error.message) && /陆沉摘下耳机/u.test(error.message));
});

test('literal visual evidence reuses the same form quote without adding occurrences', async () => {
  const { document } = await prepareScreenplaySource({ projectId: 'references', filename: 'references.txt',
    buffer: Buffer.from('第1集\n1-1 日 内 咖啡厅\n苏清月看向茶几。陆沉坐在沙发上。'), createdAt: new Date().toISOString(), extractDocxText: async () => '' });
  const tea = { sceneIndex: 1, text: '苏清月看向茶几。' };
  const sofa = { sceneIndex: 1, text: '陆沉坐在沙发上。' };
  const form = { proposedName: '内景', scriptSetting: '茶几', scriptSettingEvidence: [tea], visualDescription: '茶几', evidence: [], occurrenceFacts: [sofa] };
  const entity = { name: '咖啡厅', category: 'scenes', aliases: [], evidence: [], identityFacts: [], relationships: [], visualForms: [form] };
  const convert = entities => canonicalCandidates({ output: { entities }, category: 'scene_props', episode: document.episodes[0], document });
  const [result] = convert([entity]);
  assert.equal(result.keyEvidence.length, 1);
  assert.equal(result.keyEvidence[0].text, tea.text);
  assert.deepEqual(result.occurrenceFacts.map(quote => quote.text), [sofa.text]);
  assert.equal(form.evidence.length, 0, 'raw model answer remains unchanged');
  const unsupported = { ...entity, visualForms: [{ ...form, scriptSetting: '', scriptSettingEvidence: [] }] };
  assert.throws(() => convert([unsupported, { ...entity, name: '另一场景' }]), { code: 'EPISODE_CANDIDATE_SCRIPT_SETTING_INVALID' });
  assert.throws(() => convert([{ ...entity, visualForms: [{ ...form, scriptSettingEvidence: [{ ...tea, text: '不存在的茶几原文。' }] }] }]));
});

test('visual descriptions may end at a projection boundary before a source action clause', async () => {
  const { document } = await prepareScreenplaySource({ projectId: 'projection-boundary', filename: 'projection-boundary.txt',
    buffer: Buffer.from('第1集\n1-1 日 外 荒原\n△一头体型接近老虎的巨狼，浑身灰色鬃毛，嘴角流淌着涎水，猩红双眼警惕地扫视四周。'),
    createdAt: new Date().toISOString(), extractDocxText: async () => '' });
  const quote = { sceneIndex: 1, text: '△一头体型接近老虎的巨狼，浑身灰色鬃毛，嘴角流淌着涎水，猩红双眼警惕地扫视四周。' };
  const [result] = canonicalCandidates({ category: 'creatures', episode: document.episodes[0], document,
    output: { entities: [{ name: '变异荒原狼', category: 'creatures', aliases: [], evidence: [quote], identityFacts: [], relationships: [], visualForms: [{
      proposedName: '灰色鬃毛、猩红双眼的变异荒原狼', scriptSetting: '', scriptSettingEvidence: [],
      visualDescription: '一头体型接近老虎的巨狼，浑身灰色鬃毛，嘴角流淌着涎水，猩红双眼。', evidence: [quote],
      occurrenceFacts: [quote], existingVisualId: null,
      visualScope: { basis: 'observation', appliesTo: [quote], temporaryStates: [] }
    }], existingEntityId: null, revision: null }] } });
  assert.equal(result.keyEvidence.length, 1);
  assert.equal(result.keyEvidence[0].text, quote.text);
});
