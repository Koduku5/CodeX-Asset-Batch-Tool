import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { materializeEpisodeJsonDocuments } from '../src/server/screenplay-pipeline/episode-json-service.mjs';

test('screenplay split stage materializes one structured JSON document per episode', async (context) => {
  const projectRoot = await mkdtemp(join(tmpdir(), 'ka-episode-json-'));
  context.after(() => rm(projectRoot, { recursive: true, force: true }));
  const normalizedText = [
    '第一集 起点',
    '第1场 客厅',
    '林默推门。',
    '第二集 转折',
    '第1场 街道',
    '林默离开。'
  ].join('\n');
  const bytes = Buffer.from(normalizedText, 'utf8');
  const secondEpisodeStart = bytes.indexOf(Buffer.from('第二集', 'utf8'));
  const firstSceneStart = bytes.indexOf(Buffer.from('第1场 客厅', 'utf8'));
  const secondSceneStart = bytes.indexOf(Buffer.from('第1场 街道', 'utf8'));
  const document = {
    sourceFingerprint: 'a'.repeat(64),
    sourceManifest: [{ name: '短剧本.txt', size: bytes.length, sha256: 'b'.repeat(64) }],
    normalizedText,
    episodes: [{
      episodeIndex: 1,
      originalLabel: '第一集 起点',
      labelSpan: { startByte: 0, endByte: Buffer.byteLength('第一集 起点', 'utf8') },
      sourceSpan: { startByte: 0, endByte: secondEpisodeStart },
      scenes: [{
        sceneIndex: 1,
        episodeIndex: 1,
        originalLabel: '第1场 客厅',
        labelSpan: { startByte: firstSceneStart, endByte: firstSceneStart + Buffer.byteLength('第1场 客厅', 'utf8') },
        sourceSpan: { startByte: firstSceneStart, endByte: secondEpisodeStart }
      }]
    }, {
      episodeIndex: 2,
      originalLabel: '第二集 转折',
      labelSpan: { startByte: secondEpisodeStart, endByte: secondEpisodeStart + Buffer.byteLength('第二集 转折', 'utf8') },
      sourceSpan: { startByte: secondEpisodeStart, endByte: bytes.length },
      scenes: [{
        sceneIndex: 2,
        episodeIndex: 2,
        originalLabel: '第1场 街道',
        labelSpan: { startByte: secondSceneStart, endByte: secondSceneStart + Buffer.byteLength('第1场 街道', 'utf8') },
        sourceSpan: { startByte: secondSceneStart, endByte: bytes.length }
      }]
    }]
  };

  const first = await materializeEpisodeJsonDocuments({ projectRoot, document });
  const replay = await materializeEpisodeJsonDocuments({ projectRoot, document });

  assert.deepEqual(first, { completed: 2, total: 2 });
  assert.deepEqual(replay, first);
  const episode = JSON.parse(await readFile(
    join(projectRoot, 'cache', 'screenplay', '单集原文', '第0001集.json'),
    'utf8'
  ));
  assert.deepEqual(episode, {
    version: 1,
    kind: 'screenplay-episode',
    sourceFingerprint: 'a'.repeat(64),
    sourceManifest: document.sourceManifest,
    episodeIndex: 1,
    originalLabel: '第一集 起点',
    sourceSpan: document.episodes[0].sourceSpan,
    text: normalizedText.slice(0, normalizedText.indexOf('第二集')),
    scenes: [{
      sceneIndex: 1,
      originalLabel: '第1场 客厅',
      sourceSpan: document.episodes[0].scenes[0].sourceSpan,
      text: normalizedText.slice(normalizedText.indexOf('第1场 客厅'), normalizedText.indexOf('第二集'))
    }]
  });
});

test('screenplay split rejects an episode directory junction instead of writing outside the project', async (context) => {
  const projectRoot = await mkdtemp(join(tmpdir(), 'ka-episode-json-project-'));
  const outsideRoot = await mkdtemp(join(tmpdir(), 'ka-episode-json-outside-'));
  context.after(() => Promise.all([
    rm(projectRoot, { recursive: true, force: true }),
    rm(outsideRoot, { recursive: true, force: true })
  ]));
  const screenplayRoot = join(projectRoot, 'cache', 'screenplay');
  await mkdir(screenplayRoot, { recursive: true });
  try {
    await symlink(
      outsideRoot,
      join(screenplayRoot, '单集原文'),
      process.platform === 'win32' ? 'junction' : 'dir'
    );
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOSYS'].includes(error?.code)) {
      context.skip(`symbolic links unavailable: ${error.code}`);
      return;
    }
    throw error;
  }
  const normalizedText = '第一集 起点\n第1场 客厅\n林默推门。';
  const byteLength = Buffer.byteLength(normalizedText, 'utf8');
  const document = {
    sourceFingerprint: 'a'.repeat(64),
    sourceManifest: [{ name: '短剧本.txt', size: byteLength, sha256: 'b'.repeat(64) }],
    normalizedText,
    episodes: [{
      episodeIndex: 1,
      originalLabel: '第一集 起点',
      sourceSpan: { startByte: 0, endByte: byteLength },
      scenes: [{
        sceneIndex: 1,
        originalLabel: '第1场 客厅',
        sourceSpan: { startByte: Buffer.byteLength('第一集 起点\n', 'utf8'), endByte: byteLength }
      }]
    }]
  };

  await assert.rejects(
    materializeEpisodeJsonDocuments({ projectRoot, document }),
    { code: 'SCREENPLAY_EPISODE_JSON_UNSAFE' }
  );
  assert.deepEqual(await readdir(outsideRoot), []);
});

test('screenplay split never writes through a directory replaced after validation', async (context) => {
  const projectRoot = await mkdtemp(join(tmpdir(), 'ka-episode-json-race-project-'));
  const outsideRoot = await mkdtemp(join(tmpdir(), 'ka-episode-json-race-outside-'));
  context.after(() => Promise.all([
    rm(projectRoot, { recursive: true, force: true }),
    rm(outsideRoot, { recursive: true, force: true })
  ]));
  const normalizedText = '第一集 起点\n第1场 客厅\n林默推门。';
  const byteLength = Buffer.byteLength(normalizedText, 'utf8');
  const document = {
    sourceFingerprint: 'a'.repeat(64),
    sourceManifest: [{ name: '短剧本.txt', size: byteLength, sha256: 'b'.repeat(64) }],
    normalizedText,
    episodes: [{
      episodeIndex: 1,
      originalLabel: '第一集 起点',
      sourceSpan: { startByte: 0, endByte: byteLength },
      scenes: []
    }]
  };
  const directory = join(projectRoot, 'cache', 'screenplay', '单集原文');

  await assert.rejects(materializeEpisodeJsonDocuments({
    projectRoot,
    document,
    maybeFault: async (point) => {
      if (point !== 'episode_json_before_publish') return;
      await mkdir(join(projectRoot, 'cache', 'screenplay'), { recursive: true });
      await rm(directory, { recursive: true, force: true });
      await symlink(outsideRoot, directory, process.platform === 'win32' ? 'junction' : 'dir');
    }
  }), { code: 'SCREENPLAY_EPISODE_JSON_UNSAFE' });

  assert.deepEqual(await readdir(outsideRoot), []);
});

test('screenplay split binds the exact parent identity during namespace publication', async (context) => {
  if (process.platform !== 'win32') {
    context.skip('exact target-parent publication binding is provided by the Windows adapter');
    return;
  }
  const projectRoot = await mkdtemp(join(tmpdir(), 'ka-episode-parent-race-project-'));
  const outsideRoot = await mkdtemp(join(tmpdir(), 'ka-episode-parent-race-outside-'));
  context.after(() => Promise.all([
    rm(projectRoot, { recursive: true, force: true }),
    rm(outsideRoot, { recursive: true, force: true })
  ]));
  const normalizedText = '第一集 起点\n第1场 客厅\n林默推门。';
  const byteLength = Buffer.byteLength(normalizedText, 'utf8');
  const document = {
    sourceFingerprint: 'a'.repeat(64),
    sourceManifest: [{ name: '短剧本.txt', size: byteLength, sha256: 'b'.repeat(64) }],
    normalizedText,
    episodes: [{
      episodeIndex: 1,
      originalLabel: '第一集 起点',
      sourceSpan: { startByte: 0, endByte: byteLength },
      scenes: []
    }]
  };
  const screenplayRoot = join(projectRoot, 'cache', 'screenplay');
  const parkedRoot = join(projectRoot, 'cache', 'screenplay-before-parent-swap');
  let swapped = false;

  await assert.rejects(materializeEpisodeJsonDocuments({
    projectRoot,
    document,
    maybeFault: async (point) => {
      if (point !== 'episode_json_after_parent_identity_before_publish') return;
      await rename(screenplayRoot, parkedRoot);
      await symlink(outsideRoot, screenplayRoot, 'junction');
      swapped = true;
    }
  }), { code: 'SCREENPLAY_EPISODE_JSON_UNSAFE' });

  if (swapped) {
    await unlink(screenplayRoot);
    await rename(parkedRoot, screenplayRoot);
  }
  assert.deepEqual(await readdir(outsideRoot), []);
});
