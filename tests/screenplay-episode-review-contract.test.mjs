import test from 'node:test';
import assert from 'node:assert/strict';
import { validateEpisodeReview, EPISODE_REVIEW_INSTRUCTIONS } from '../src/server/screenplay-pipeline/episode-review-contract.mjs';

const tasks = [
  { category: 'people', prompt: '人物仅提取实际入画者。称呼不自动证明人物关系。' },
  { category: 'scene_props', prompt: '背景陈设归场景；独立移动的物件可作为道具。' },
  { category: 'creatures', prompt: '造型描述只包含有依据的可见外观。' },
  { category: 'narrative', prompt: '不得把相邻事件自动解释成因果。' }
];
const prefix = '第1集\n1-1 日 内 前厅\n前集内容。\n';
const sceneOne = '2-1 日 内 房间\n甲称乙为学弟。\n她站起身。\n她站起身。\n';
const sceneTwo = '2-2 日 外 街道\n碎石声响起，猿猴冲出。';
const startByte = Buffer.byteLength(prefix), sceneStart = startByte + Buffer.byteLength('第2集\n');
const sceneSplit = sceneStart + Buffer.byteLength(sceneOne), endByte = sceneSplit + Buffer.byteLength(sceneTwo);
const episode = { episodeIndex: 2, text: '第2集\n' + sceneOne + sceneTwo, sourceSpan: { startByte, endByte },
  scenes: [{ sceneIndex: 3, sourceSpan: { startByte: sceneStart, endByte: sceneSplit } },
    { sceneIndex: 4, sourceSpan: { startByte: sceneSplit, endByte } }] };
const review = () => ({ accepted: ['people', 'scene_props', 'creatures'], rework: [{ category: 'narrative',
  instruction: '移除摘要中未经原文确认的惊动因果关系，保留声音和冲出的先后事件。',
  ruleBasis: '不得把相邻事件自动解释成因果。', evidence: [{ sceneIndex: 4, text: '碎石声响起，猿猴冲出。' }],
  reconsiderationReason: '' }] });
const options = { tasks, episode };
const invalid = fn => assert.throws(fn, { code: 'EPISODE_PARENT_REVIEW_INVALID' });

test('parent rework requires a category rule and uniquely locatable current-episode evidence', () => {
  const input = review(), before = structuredClone(input);
  assert.deepEqual(validateEpisodeReview(input, options), input);
  assert.deepEqual(input, before);
  for (const change of [
    item => { delete item.evidence; }, item => { item.evidence = []; },
    item => { item.ruleBasis = ''; }, item => { item.ruleBasis = tasks[0].prompt; },
    item => { item.evidence = [{ sceneIndex: 4, text: '甲称乙为学弟。' }]; },
    item => { item.evidence = [{ sceneIndex: 1, text: '前集内容。' }]; },
    item => { item.evidence = [{ sceneIndex: 4, text: '碎石声惊动了猿猴。' }]; },
    item => { item.evidence = [{ sceneIndex: 3, text: '她站起身。' }]; },
    item => { item.instruction = ' '; }, item => { delete item.reconsiderationReason; }
  ]) {
    const value = review(); change(value.rework[0]);
    invalid(() => validateEpisodeReview(value, options));
  }
});

test('unchanged accepted output cannot reopen without explanation, while an admitted prior oversight can', () => {
  const input = review(), reopening = { ...options, acceptedCategories: ['narrative'] };
  invalid(() => validateEpisodeReview(input, reopening));
  input.rework[0].reconsiderationReason = '此前审核漏查摘要因果；原始声音与冲出引文并未说明惊动关系。';
  assert.deepEqual(validateEpisodeReview(input, reopening), input);
  input.rework[0].evidence = [];
  invalid(() => validateEpisodeReview(input, reopening));
});

test('review categories must partition all four tasks and malformed reviews never become acceptance', () => {
  for (const value of [null, {}, { accepted: [], rework: [] },
    { ...review(), accepted: ['people', 'people', 'creatures'] },
    { ...review(), accepted: ['people', 'scene_props', 'creatures', 'narrative'] },
    { accepted: ['people', 'scene_props', 'creatures'], rework: [null] }]) {
    invalid(() => validateEpisodeReview(value, options));
  }
  const accepted = { accepted: tasks.map(task => task.category), rework: [] };
  assert.deepEqual(validateEpisodeReview(accepted, options), accepted);
});

test('invalid or out-of-episode scene spans cannot borrow nearby source text', () => {
  for (const mutate of [
    value => { value.scenes[1].sourceSpan.startByte = startByte - 1; },
    value => { value.scenes[1].sourceSpan.endByte = endByte + 1; },
    value => { value.scenes[1].sourceSpan.startByte = sceneSplit + Buffer.byteLength('2-2 日 外 街道\n') + 1; },
    value => { value.sourceSpan.endByte++; },
    value => { value.scenes.push(structuredClone(value.scenes[1])); }
  ]) {
    const value = structuredClone(episode); mutate(value);
    invalid(() => validateEpisodeReview(review(), { ...options, episode: value }));
  }
  assert.match(EPISODE_REVIEW_INSTRUCTIONS, /ruleBasis/);
  assert.match(EPISODE_REVIEW_INSTRUCTIONS, /reconsiderationReason/);
});
