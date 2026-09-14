import test from 'node:test';
import assert from 'node:assert/strict';
import { buildEpisodeAssetDirectory } from '../src/server/screenplay-pipeline/episode-asset-directory.mjs';
import { canonicalVisualScope, directoryVisualObservations, projectDirectoryVisual } from '../src/server/screenplay-pipeline/directory-visual-scope.mjs';

test('editing markers alone are not evidence and real unmatched prose remains invalid', () => {
  const quote = { sceneIndex: 1, text: '【插入闪回】', sourceSpan: { startByte: 0, endByte: 18 } };
  const scope = { basis: 'recollection', appliesTo: [quote], temporaryStates: [] };
  assert.throws(() => canonicalVisualScope(scope, value => value), { code: 'EPISODE_VISUAL_SCOPE_INVALID' });
  const real = { ...quote, text: '【回忆】他走进学校。' };
  const canonical = canonicalVisualScope({ ...scope, appliesTo: [quote, real] }, value => value);
  assert.deepEqual(canonical.appliesTo, [real]);
  assert.throws(() => directoryVisualObservations({ visualScope: canonical, occurrenceFacts: [],
    entity: { name: '学校' }, proposedName: '原貌' }), { code: 'EPISODE_VISUAL_SCOPE_INVALID' });
});

test('one unchanged design retains present and recollection scopes without a duplicate asset', () => {
  const present = { sceneIndex: 1, text: '陆沉在荒原醒来。', sourceSpan: { startByte: 10, endByte: 40 } };
  const memory = { sceneIndex: 2, text: '回忆中陆沉摘下耳机。', sourceSpan: { startByte: 80, endByte: 120 } };
  const candidate = { candidateId: 'c1', episodeIndex: 1, category: 'characters',
    association: { entityId: null, visualId: null },
    entity: { localId: 'e1', name: '陆沉', aliases: [], evidence: [], identityFacts: [], relationships: [] },
    proposedName: '默认形态', scriptSetting: '', visualDescription: '', keyEvidence: [], occurrenceFacts: [present, memory],
    visualScope: [{ basis: 'observation', appliesTo: [present], temporaryStates: [] },
      { basis: 'recollection', appliesTo: [memory], temporaryStates: [] }] };
  const directory = buildEpisodeAssetDirectory({ sourceFingerprint: 's', previousRevision: null,
    episodeIndex: 1, candidates: [candidate], checkpoints: [] });
  assert.equal(directory.visuals.length, 1);
  const visual = directory.visuals[0];
  assert.equal(visual.occurrenceFacts.length, 2);
  assert.deepEqual(visual.observations.map(o => o.basis), ['observation', 'recollection']);
  assert.equal(projectDirectoryVisual(visual, { episodeIndex: 1, sourceSpan: memory.sourceSpan }).observations[0].basis, 'recollection');
  assert.equal(projectDirectoryVisual(visual, { episodeIndex: 1, sourceSpan: present.sourceSpan }).visualDescription, '');
});

test('a new boulder is scoped to its appearance, and the old empty design can recur', () => {
  let directory = null;
  const make = (episodeIndex, label, text, reuse = null) => {
    const quote = { sceneIndex: 1, text, sourceSpan: { startByte: episodeIndex * 100, endByte: episodeIndex * 100 + 30 } };
    const candidate = { candidateId: `c${episodeIndex}`, episodeIndex, category: 'scenes',
      association: { entityId: directory?.entities[0].entityId ?? null, visualId: reuse },
      entity: { localId: `e${episodeIndex}`, name: '山洞', aliases: [], evidence: [quote] },
      proposedName: label, scriptSetting: text, visualDescription: text, keyEvidence: [quote], occurrenceFacts: [quote],
      visualScope: { basis: episodeIndex === 17 ? 'explicit_change' : 'observation', appliesTo: [quote], temporaryStates: [] } };
    directory = buildEpisodeAssetDirectory({ sourceFingerprint: 's', previousRevision: directory?.revision ?? null,
      episodeIndex, candidates: [candidate], checkpoints: [] }, directory);
    return quote.sourceSpan;
  };
  const first = make(1, '原貌', '山洞空无一物。');
  const a = directory.visuals[0].visualId;
  const changed = make(17, '巨石堵门', '巨石落下堵住洞口。');
  const again = make(18, '原貌', '巨石被移走，山洞恢复空旷。', a);
  assert.equal(directory.visuals.length, 2);
  assert.equal(projectDirectoryVisual(directory.visuals[0], { episodeIndex: 1, sourceSpan: first }).visualDescription, '山洞空无一物。');
  assert.equal(projectDirectoryVisual(directory.visuals[1], { episodeIndex: 1, sourceSpan: first }).visualDescription, '');
  assert.equal(projectDirectoryVisual(directory.visuals[1], { episodeIndex: 17, sourceSpan: changed }).visualDescription, '巨石落下堵住洞口。');
  assert.equal(projectDirectoryVisual(directory.visuals[0], { episodeIndex: 18, sourceSpan: again }).visualDescription, '巨石被移走，山洞恢复空旷。');
});

test('same-scene positions and recollection retain exact scope and temporary state', () => {
  const early = { startByte: 10, endByte: 30 }, late = { startByte: 50, endByte: 80 };
  const visual = { visualId: 'a', entityId: 'person', assetName: '小明【女仆装】', observations: [
    { episodeIndex: 2, basis: 'recollection', description: '黑白女仆装', evidence: [],
      appliesTo: [{ sourceSpan: early }], temporaryStates: [] },
    { episodeIndex: 2, basis: 'observation', description: '黑白女仆装', evidence: [],
      appliesTo: [{ sourceSpan: late }], temporaryStates: [{ state: '湿发', evidence: [{ sourceSpan: late, text: '洗浴后头发滴水' }] }] }
  ] };
  assert.deepEqual(projectDirectoryVisual(visual, { episodeIndex: 2, sourceSpan: early }).temporaryStates, []);
  assert.equal(projectDirectoryVisual(visual, { episodeIndex: 2, sourceSpan: late }).temporaryStates[0].state, '湿发');
  assert.equal(projectDirectoryVisual(visual, { episodeIndex: 2, sourceSpan: late }).visualDescription, '黑白女仆装');
});
