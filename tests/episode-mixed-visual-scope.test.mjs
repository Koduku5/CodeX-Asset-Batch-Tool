import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareScreenplaySource } from '../src/server/screenplay-pipeline/source-document.mjs';
import { extractEpisodeCandidates } from '../src/server/screenplay-pipeline/episode-candidate-extraction.mjs';
import { readEpisodeCandidateResult } from '../src/server/screenplay-pipeline/episode-candidate-store.mjs';
import { linkedEpisodeSessionFixture } from './fixtures/linked-episode-session.mjs';

for (const mode of ['plain', 'control_markers']) test(`mixed present/recollection scope preserves real occurrences: ${mode}`, async t => {
  const projectRoot = await mkdtemp(join(tmpdir(), 'ka-mixed-scope-'));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  const { document: source } = await prepareScreenplaySource({ projectId: 'scope', filename: 'scope.txt',
    buffer: Buffer.from('第1集\n1-1 日 外 荒原\n陆沉在荒原醒来。\n1-2 日 内 网吧\n【插入闪回】\n【回忆】陆沉摘下耳机。\n【闪回结束】'),
    createdAt: '2026-09-11T00:00:00.000Z', extractDocxText: async () => '' });
  const document = { ...source, phase: 'frozen' };
  const now = { sceneIndex: 1, text: '陆沉在荒原醒来。' };
  const memory = { sceneIndex: 2, text: '【回忆】陆沉摘下耳机。' };
  const extraction = await extractEpisodeCandidates({ projectRoot, document, episodeIndex: 1, operationId: 'scope',
    runEpisodeSession: linkedEpisodeSessionFixture((task, input) => {
      assert.equal(input.episode.structure.scenes[0].location, '荒原');
      assert.equal(input.episode.structure.scenes[1].location, '网吧');
      return task.category === 'narrative' ? { narrativeEvents: [] } : {
      entities: task.category === 'people' ? [{ name: '陆沉', category: 'characters', subjectKind: 'individual',
        existingEntityId: null, revision: null, aliases: [], evidence: [], identityFacts: [], relationships: [],
        visualForms: [{ proposedName: '默认形态', existingVisualId: null, scriptSetting: '', scriptSettingEvidence: [],
          visualDescription: '', evidence: [], occurrenceFacts: [now, memory],
          visualScope: [{ basis: 'observation', appliesTo: [now], temporaryStates: [] },
            { basis: 'recollection', appliesTo: mode === 'control_markers'
              ? [{ sceneIndex: 2, text: '【插入闪回】' }, memory, { sceneIndex: 2, text: '【闪回结束】' }] : [memory], temporaryStates: [] }] }] }] : []
    }; }) });
  assert.equal(extraction.status, 'succeeded', JSON.stringify(extraction.lastFailure));
  const saved = await readEpisodeCandidateResult(projectRoot, 1, document);
  assert.equal(saved.candidates.length, 1);
  assert.equal(saved.directory.visuals.length, 1);
  assert.deepEqual(saved.directory.visuals[0].observations.map(o => o.basis), ['observation', 'recollection']);
  assert.equal(saved.directory.visuals[0].occurrenceFacts.length, 2);
  assert.equal(saved.directory.visuals[0].visualDescription, '');
  assert.deepEqual(saved.directory.visuals[0].observations[1].appliesTo.map(q => q.text), [memory.text]);
});
