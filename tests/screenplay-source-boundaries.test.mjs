import assert from 'node:assert/strict';
import test from 'node:test';

import { prepareScreenplaySource } from '../src/server/screenplay-pipeline/source-document.mjs';
import { createEpisodeJsonDocument } from '../src/server/screenplay-pipeline/episode-json-service.mjs';

const prepare = async (text) => (await prepareScreenplaySource({
  projectId: 'boundary-fixture',
  filename: 'screenplay.txt',
  buffer: Buffer.from(text),
  extractDocxText: async () => { throw new Error('TXT must not use the DOCX extractor'); },
  createdAt: '2026-09-05T00:00:00.000Z'
})).document;

test('two-line scene cards retain numbers, cast, body and UTF-8 source spans', async () => {
  const text = [
    '第1集 暗流汹涌！',
    '  1：',
    '',
    '场景：洛阳永和里·袁隗府书房 - 内景 - 日',
    '人物：袁隗、袁基',
    '袁隗：说。',
    '2：',
    '场景：洛阳·大将军府正厅 - 内景 - 日',
    '△有人入内。',
    '第1集（完）',
    '第2集 转折',
    '1:',
    '场景: 府门 - 外景 - 清晨',
    '人物：侍从',
    '△马车停下。',
    '第2集 （完）'
  ].join('\n');
  const document = await prepare(text);
  assert.deepEqual(document.episodes.map(e => e.scenes.length), [2, 1]);
  assert.deepEqual(document.episodes.flatMap(e => e.scenes.map(s => s.sceneIndex)), [1, 2, 3]);
  const bytes = Buffer.from(text);
  for (const episode of document.episodes) {
    for (const scene of episode.scenes) {
      assert.equal(bytes.subarray(scene.labelSpan.startByte, scene.labelSpan.endByte).toString().trim(), scene.originalLabel);
      assert.equal(scene.episodeIndex, episode.episodeIndex);
    }
  }
  const first = createEpisodeJsonDocument(document, document.episodes[0]);
  assert.equal(first.scenes[0].text, text.slice(text.indexOf('  1：'), text.indexOf('2：')));
  assert.match(first.scenes[0].originalLabel, /^1：\n\n场景：/u);
  assert.match(first.scenes[1].text, /第1集（完）\n$/u);
  assert.equal(document.episodes[1].originalLabel, '第2集 转折');
});

test('explicit scene labels work without a separate number and mix with existing headings', async () => {
  const document = await prepare([
    '# 第一集 起点', '## 场景：书房', '人物：甲', '甲：请进。',
    '第2场 庭院', '△出门。', '1-3 城门', '△马车离开。',
    '## 场景4 大厅', '△落座。'
  ].join('\n'));
  assert.deepEqual(document.episodes[0].scenes.map(s => s.originalLabel), [
    '## 场景：书房', '第2场 庭院', '1-3 城门', '## 场景4 大厅'
  ]);
});

test('standalone numbers, cast and scene mentions in dialogue are not boundaries', async () => {
  for (const text of [
    '第一集 起点\n1：\n人物：甲\n甲：说。',
    '第一集 起点\n甲：场景：这里是一间书房。',
    '第一集 起点\n场景：\n人物：甲',
    '场景：书房\n甲：说。'
  ]) {
    await assert.rejects(prepare(text), { code: 'SCREENPLAY_BOUNDARIES_UNRECOGNIZED' });
  }
});

test('episode closing markers never create phantom episodes', async () => {
  for (const ending of ['（完）', ' （完）', ' (完)', ' 完', ' 结束', ' 终！']) {
    const document = await prepare(`第一集 起点\n第1场 书房\n甲：说。\n第一集${ending}`);
    assert.equal(document.episodes.length, 1);
  }
});
