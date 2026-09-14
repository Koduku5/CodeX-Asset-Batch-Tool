import assert from 'node:assert/strict';
import test from 'node:test';
import { readEpisodeDirectoryPage, prefetchEpisodeDirectory, compactEpisodeDirectoryReadPages } from '../src/server/screenplay-pipeline/episode-directory-context.mjs';
import { runHostEpisodeSession } from '../src/server/screenplay-pipeline/host-episode-session.mjs';
import { episodeCandidateOutputSchema } from '../src/server/screenplay-pipeline/episode-candidate-schema.mjs';
import { createDirectoryReferenceExchange } from '../src/server/screenplay-pipeline/directory-reference-exchange.mjs';
import { compactDirectoryInputQuotes } from '../src/server/screenplay-pipeline/directory-input-quotes.mjs';
const entity = i => ({ entityId: `e${i}`, name: `资产${i}`, category: 'props', aliases: [], identityFacts: [], relationships: [], evidence: [] });

test('props prefetch prioritizes action-line aliases over long inventory names without hiding any index entries', () => {
  const inventory = Array.from({ length: 8 }, (_, i) => ({ ...entity(i), name: `库存物资长名称${i}` }));
  const used = { ...entity(8), name: '初级雨水净水器', aliases: [{ name: '净水器' }] };
  const directory = { entities: [...inventory, used], visuals: [] };
  const episode = { text: `【资源统计】\n${inventory.map(e => e.name).join('，')}\n△他用净水器接水。` };
  const pages = prefetchEpisodeDirectory(directory, episode, 'props');
  assert.ok(pages.flatMap(page => page.entities).some(e => e.entityId === used.entityId), 'actual action reference must not lose all eight slots to inventory strings');
  assert.equal(readEpisodeDirectoryPage(directory, { category: 'props' }).entities.length, 9);
});

test('prefetch keeps direct hits whose raw details exceed the transport budget', () => {
  const quote = { sceneIndex: 1, text: '历史原文'.repeat(3000), sourceSpan: { startByte: 0, endByte: 36000 } };
  const directory = { revision: 'r1', entities: ['林清雪', '苏清月', '陆沉'].map((name, i) => ({
    ...entity(i), name, category: 'characters', evidence: [quote],
    identityFacts: [{ factId: `f${i}`, statement: '学生', qualification: '', evidence: [quote] }]
  })), visuals: [] };
  const pages = prefetchEpisodeDirectory(directory, { text: '林清雪、苏清月和陆沉进入院子。' }, 'people');
  assert.deepEqual(pages.flatMap(page => page.entities.map(item => item.entityId)), ['e0', 'e1', 'e2']);
  for (const page of pages) assert.ok(Buffer.byteLength(JSON.stringify(compactDirectoryInputQuotes(page))) <= 96 * 1024);
});

for (const category of ['characters', 'scenes', 'props', 'creatures']) {
  test(`${category} detail budget uses lossless transport without losing evidence`, () => {
    const quote = { sceneIndex: 1, text: '完整历史依据'.repeat(3000), sourceSpan: { startByte: 0, endByte: 54000 } };
    const entities = [1, 2].map(i => ({ ...entity(i), category, evidence: [quote],
      identityFacts: [{ statement: `事实${i}`, evidence: [quote] }] }));
    const page = readEpisodeDirectoryPage({ entities, visuals: [] }, { entityIds: ['e1', 'e2'] });
    assert.ok(Buffer.byteLength(JSON.stringify(page)) > 96 * 1024);
    assert.ok(Buffer.byteLength(JSON.stringify(compactDirectoryInputQuotes(page))) <= 96 * 1024);
    assert.deepEqual(page.entities.map(e => e.evidence), entities.map(e => e.evidence));
    assert.deepEqual(page.entities.map(e => e.identityFacts), entities.map(e => e.identityFacts));
  });
}

test('irreducible details still fail the unchanged capacity limit', () => {
  const large = { ...entity(1), evidence: [{ sceneIndex: 1, text: '原文'.repeat(20000) }] };
  assert.throws(() => readEpisodeDirectoryPage({ entities: [large], visuals: [] }, { entityIds: ['e1'] }),
    { code: 'EPISODE_DIRECTORY_CAPACITY' });
});

test('host carries oversized raw details and next index cursor through lossless transport', async () => {
  const quote = { sceneIndex: 1, text: '历史依据'.repeat(4000) };
  const directory = { revision: 'large', entities: Array.from({ length: 201 }, (_, i) => ({ ...entity(i),
    ...(i < 2 ? { evidence: [quote], identityFacts: [{ statement: '事实', evidence: [quote] }] } : {}) })), visuals: [] };
  const sourceFingerprint = 'f'.repeat(64), captured = [];
  const result = await runHostEpisodeSession({ invocation: {
    phase: 'extract', projectId: 'project', directory, episode: { episodeIndex: 57, text: '新的动作。' }, session: {},
    authorizeDispatch: async () => {}, recordInvocationIdentity: async () => {}, recordRequest: async () => {}, onChildResult: async () => {},
    tasks: [{ category: 'props', execute: true, attempt: 1, prompt: '道具规则',
      outputSchema: episodeCandidateOutputSchema({ episodeIndex: 57, category: 'props', sourceFingerprint, version: 16 }) }]
  }, runTurn: async input => {
    captured.push(createDirectoryReferenceExchange(directory).decode(input.taskData));
    return { threadId: 't', turnId: `t${captured.length}`, toolCalls: [], output: {
      episodeIndex: 57, category: 'props', sourceFingerprint, entities: [], quotePool: [],
      directoryRequest: captured.length === 1 ? { cursor: '200', entityIds: ['e0', 'e1'] } : null
    } };
  } });
  assert.equal(result.results[0].error, undefined);
  assert.equal(captured.length, 2);
  const input = captured[1];
  assert.deepEqual(input.directory.entities.map(e => e.entityId), ['e200']);
  assert.deepEqual(input.directoryQuotes, [quote]);
  const details = input.readPages.filter(p => p.coverage === 'requested_entities').flatMap(p => p.entities);
  assert.deepEqual(details.map(e => e.entityId), ['e0', 'e1']);
  for (const e of details) assert.deepEqual(input.directoryQuotes[e.evidence[0].directoryQuoteRef], quote);
  assert.ok(Buffer.byteLength(JSON.stringify(input)) < 192 * 1024);
});

test('host sends each requested detail once across current page and readPages', async () => {
  const sourceFingerprint = 'f'.repeat(64);
  const directory = { revision: 'r1', entities: [entity(1), entity(2)], visuals: [
    { entityId: 'e1', visualId: 'v1', label: '默认', visualDescription: '', evidence: [] }
  ] };
  const captured = [];
  const result = await runHostEpisodeSession({ invocation: {
    phase: 'extract', projectId: 'project', directory, episode: { episodeIndex: 1, text: '资产1出现。' }, session: {},
    authorizeDispatch: async () => {}, recordInvocationIdentity: async () => {}, recordRequest: async () => {}, onChildResult: async () => {},
    tasks: [{ category: 'props', execute: true, attempt: 1, prompt: '道具规则',
      outputSchema: episodeCandidateOutputSchema({ episodeIndex: 1, category: 'props', sourceFingerprint, version: 16 }) }]
  }, runTurn: async input => {
    captured.push(createDirectoryReferenceExchange(directory).decode(input.taskData));
    return { threadId: 't', turnId: `turn-${captured.length}`, toolCalls: [], output: {
      episodeIndex: 1, category: 'props', sourceFingerprint, entities: [], quotePool: [],
      directoryRequest: captured.length < 3 ? { cursor: null, entityIds: ['e1'] } : null
    } };
  } });
  assert.equal(result.results[0].error, undefined);
  assert.equal(captured.length, 3);
  for (const data of captured) {
    const pages = [data.directory, ...data.readPages];
    assert.equal(pages.filter(page => page.coverage === 'requested_entities').flatMap(page => page.entities)
      .filter(item => item.entityId === 'e1').length, 1);
    assert.ok(pages.some(page => page.coverage === 'index_page' && page.entities.some(item => item.entityId === 'e2')));
  }
});

test('directory index defers identity and relationship facts to requested entity details', () => {
  const quote = { sceneIndex: 1, text: '原文依据' };
  const directory = { entities: [{ entityId: 'person-1', name: '林清雪', category: 'characters', aliases: [{ name: '清雪' }, { name: '那个谁' }, { name: ' ' }],
    identityFacts: [{ factId: 'fact-1', statement: '曾为守城校尉', qualification: '曾任', evidence: [quote] }],
    relationships: [{ factId: 'rel-1', targetName: '苏清月', relation: '哥哥', qualification: '', evidence: [quote] }],
    evidence: [quote] }], visuals: [] };
  const index = readEpisodeDirectoryPage(directory);
  assert.equal(index.coverage, 'index_page');
  assert.equal(index.entities[0].identityFacts, undefined);
  assert.equal(index.entities[0].relationships, undefined);
  assert.equal(index.entities[0].identityFactCount, 1);
  assert.equal(index.entities[0].relationshipCount, 1);
  assert.deepEqual(index.entities[0].aliases, ['清雪']);

  const detail = readEpisodeDirectoryPage(directory, { entityIds: ['person-1'] });
  assert.deepEqual(detail.entities[0].identityFacts, directory.entities[0].identityFacts);
  assert.deepEqual(detail.entities[0].relationships, directory.entities[0].relationships);
});

test('category extraction receives only its own asset category in the directory index', () => {
  const directory = { entities: [
    { ...entity(1), category: 'characters', name: '人物' },
    { ...entity(2), category: 'scenes', name: '场景' },
    { ...entity(3), category: 'props', name: '道具' },
    { ...entity(4), category: 'creatures', name: '生物' }
  ], visuals: [] };
  const page = readEpisodeDirectoryPage(directory, { category: 'people' });
  assert.deepEqual(page.entities.map(item => item.category), ['characters']);
  assert.equal(page.totalEntities, 1);
  assert.deepEqual(readEpisodeDirectoryPage(directory, { category: 'scenes' }).entities.map(item => item.category), ['scenes']);
  assert.equal(readEpisodeDirectoryPage(directory, { category: 'props' }).entities[0].name, '道具');
  assert.deepEqual(readEpisodeDirectoryPage(directory, { category: 'scene_props' }).entities.map(item => item.category), ['scenes', 'props'], '旧版 scene_props 只保留兼容读取');
  assert.equal(readEpisodeDirectoryPage(directory, { category: 'narrative' }).entities.length, 0);
});

test('small directory index fits one bounded page instead of forcing 40-item round trips', () => {
  const page = readEpisodeDirectoryPage({ entities: Array.from({ length: 95 }, (_, i) => entity(i)), visuals: [] });
  assert.equal(page.entities.length, 95);
  assert.equal(page.truncated, false);
  assert.equal(page.nextCursor, null);
});

test('byte-bounded index preserves every entity through exact unread cursors', () => {
  const directory = { entities: Array.from({ length: 230 }, (_, i) => ({ ...entity(i), aliases: [{ name: '很长的真实别称'.repeat(80) + i }] })), visuals: [] };
  const seen = [];
  let cursor = null;
  do {
    const page = readEpisodeDirectoryPage(directory, { cursor });
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 96 * 1024);
    assert.ok(page.entities.length > 0);
    seen.push(...page.entities.map(e => e.entityId));
    cursor = page.nextCursor;
  } while (cursor !== null);
  assert.deepEqual(seen, directory.entities.map(e => e.entityId));
});

test('prefetch ranks specific direct hits before generic early directory entries', () => {
  const directory = { entities: [
    ...['宝箱', '奖励', '面板', '手机', '金币', '木剑', '长刀', '铁盾'].map((name, i) => ({ entityId: `generic-${i}`, name, category: 'props', aliases: [], identityFacts: [], relationships: [], evidence: [] })),
    { entityId: 'specific', name: '绿色宝箱奖励面板', category: 'props', aliases: [], identityFacts: [], relationships: [], evidence: [] }
  ], visuals: [] };
  const page = prefetchEpisodeDirectory(directory, { text: '手机旁放着金币、木剑、长刀、铁盾。绿色宝箱奖励面板弹出。' }, 'props')[0];
  assert.equal(page.entities.length, 8);
  assert.ok(page.entities.some(entity => entity.entityId === 'specific'));
});

test('repeated directory detail pages are compacted before the next model turn', () => {
  const detail = entity(1);
  const page = readEpisodeDirectoryPage({ entities: [detail], visuals: [] }, { entityIds: ['e1'] });
  const compact = compactEpisodeDirectoryReadPages([page, page]);
  assert.equal(compact.length, 1);
  assert.equal(compact[0].entities.length, 1);
  assert.deepEqual(compact[0].entities[0].identityFacts, page.entities[0].identityFacts);
});

test('repeated directory index pages are sent once after a query round', () => {
  const directory = { revision: 'r1', entities: [entity(1)], visuals: [] };
  const page = readEpisodeDirectoryPage(directory);
  const compact = compactEpisodeDirectoryReadPages([page, page]);
  assert.equal(compact.length, 1);
  assert.equal(compact[0].coverage, 'index_page');
  assert.deepEqual(compact[0].entities.map(item => item.entityId), ['e1']);
});

test('host assembles a filtered index and matching details in the first extraction request', async () => {
  const sourceFingerprint = 'f'.repeat(64);
  const directory = { revision: 'r1', entities: [
    { entityId: 'scene-1', name: '女仆咖啡厅', category: 'scenes', aliases: [],
      identityFacts: [{ factId: 'scene-fact', statement: '固定场景', evidence: [] }], relationships: [], evidence: [] },
    { entityId: 'prop-1', name: '手机', category: 'props', aliases: [],
      identityFacts: [], relationships: [], evidence: [] }
  ], visuals: [] };
  const captured = [];
  const invocation = { phase: 'extract', projectId: 'project', directory,
    episode: { episodeIndex: 1, text: '本集发生在女仆咖啡厅。' }, session: {},
    authorizeDispatch: async () => {}, recordInvocationIdentity: async () => {},
    recordRequest: async () => {}, onChildResult: async () => {},
    tasks: [{ category: 'scenes', execute: true, attempt: 1, prompt: '场景规则', instruction: null,
      outputSchema: episodeCandidateOutputSchema({ episodeIndex: 1, category: 'scenes', sourceFingerprint, version: 16 }) }] };
  const result = await runHostEpisodeSession({ invocation, runTurn: async input => {
    captured.push(input);
    return { threadId: 'thread-1', turnId: 'turn-1', toolCalls: [], output: {
      episodeIndex: 1, category: 'scenes', sourceFingerprint, entities: [], directoryRequest: null, quotePool: []
    } };
  } });
  assert.equal(result.results.length, 1);
  const taskData = createDirectoryReferenceExchange(directory).decode(captured[0].taskData);
  assert.deepEqual(taskData.directory.entities.map(item => item.category), ['scenes']);
  assert.equal(taskData.directory.entities[0].identityFacts, undefined);
  assert.deepEqual(taskData.readPages.flatMap(page => page.entities.map(item => item.entityId)), ['scene-1']);
  assert.deepEqual(taskData.readPages[0].entities[0].identityFacts, directory.entities[0].identityFacts);
  assert.equal(taskData.readPages.flatMap(page => page.entities).some(item => item.entityId === 'prop-1'), false);
});
