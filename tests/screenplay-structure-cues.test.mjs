import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareScreenplaySource } from '../src/server/screenplay-pipeline/source-document.mjs';
import { compileEpisodeStructure, parseStructuredSceneHeading } from '../src/server/screenplay-pipeline/screenplay-structure-cues.mjs';

test('restored source cues retain declared location, space and cast without separate speaker extraction', async () => {
  const text = '第1集\n1-4 日/内 女仆咖啡厅\n人物：陆沉、富二代、路人若干\n陆沉（抱住胳膊）：好冷。\n富二代（VO）：有人吗？\n【系统提示：新手宝箱】\n【书房 - 内景 - 夜】\n人物：管家\n管家：请进。';
  const { document } = await prepareScreenplaySource({ projectId: 'structure', filename: 'one.txt', buffer: Buffer.from(text),
    createdAt: '2026-09-11T00:00:00.000Z', extractDocxText: async () => '' });
  assert.equal(document.episodes[0].scenes.length, 2);
  const structure = compileEpisodeStructure(document.episodes[0], document.normalizedText);
  assert.equal(structure.authority, 'source_cues_only');
  assert.deepEqual(structure.scenes.map(({ location, time, interiorExterior }) => ({ location, time, interiorExterior })), [
    { location: '女仆咖啡厅', time: '日', interiorExterior: 'interior' },
    { location: '书房', time: '夜', interiorExterior: 'interior' }
  ]);
  assert.deepEqual(structure.scenes[0].cues.filter(cue => cue.kind === 'declared_cast').map(cue => cue.name), ['陆沉', '富二代', '路人若干']);
  assert.equal(structure.scenes[0].cues.length, 3);
  assert.equal(structure.scenes[0].cues.some(cue => Object.hasOwn(cue, 'speakerCue') || cue.kind === 'speaker'), false);
  assert.ok(document.normalizedText.includes('富二代（VO）：有人吗？'));
  for (const scene of structure.scenes) for (const cue of scene.cues) {
    assert.equal(Buffer.from(document.normalizedText).subarray(cue.evidence.sourceSpan.startByte, cue.evidence.sourceSpan.endByte).toString('utf8'), cue.evidence.text);
  }
});

test('restored header grammar handles cards and compact headings without promoting annotations', () => {
  assert.deepEqual(parseStructuredSceneHeading('场景：洛阳·书房 - 内景 - 日'), { location: '洛阳·书房', time: '日', interiorExterior: 'interior' });
  assert.deepEqual(parseStructuredSceneHeading('１—２夜/外 女仆咖啡厅'), { location: '女仆咖啡厅', time: '夜', interiorExterior: 'exterior' });
  for (const value of ['【回忆】', '【系统提示：新手宝箱】', '【场景等级：SSS】', '【今天任务是去咖啡厅！】']) assert.equal(parseStructuredSceneHeading(value), null);
});
