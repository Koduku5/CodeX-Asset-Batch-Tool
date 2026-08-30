import { mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import { writeJsonFileAtomic } from '../storage/atomic-json-file.mjs';
import { SCREENPLAY_PIPELINE_STATE_VERSION, fail, screenplayPipelineStatePath } from './contracts.mjs';
import { sourceFingerprintFor } from './source-document.mjs';

const DOCUMENT_KEYS = Object.freeze([
  'createdAt', 'episodes', 'layoutVersion', 'normalizedByteLength', 'normalizedText',
  'phase', 'projectId', 'sourceFilename', 'sourceFingerprint', 'sourceFrozenAt',
  'updatedAt', 'version'
]);
const EPISODE_KEYS = Object.freeze([
  'episodeIndex', 'labelSpan', 'originalLabel', 'scenes', 'sourceSpan'
]);
const SCENE_KEYS = Object.freeze([
  'episodeIndex', 'labelSpan', 'originalLabel', 'sceneIndex', 'sourceSpan'
]);
const exactKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join('\0') === [...keys].sort().join('\0');
const validTimestamp = (value) => typeof value === 'string' && Number.isFinite(Date.parse(value));
const validSpan = (value, maximum) => exactKeys(value, ['endByte', 'startByte'])
  && Number.isSafeInteger(value.startByte) && Number.isSafeInteger(value.endByte)
  && value.startByte >= 0 && value.startByte < value.endByte && value.endByte <= maximum;

const validEpisodes = (episodes, normalizedByteLength) => {
  if (!Array.isArray(episodes) || episodes.length === 0) return false;
  let expectedSceneIndex = 1;
  for (const [episodeOffset, episode] of episodes.entries()) {
    if (!exactKeys(episode, EPISODE_KEYS)
      || episode.episodeIndex !== episodeOffset + 1
      || typeof episode.originalLabel !== 'string' || !episode.originalLabel
      || !validSpan(episode.labelSpan, normalizedByteLength)
      || !validSpan(episode.sourceSpan, normalizedByteLength)
      || episode.labelSpan.startByte < episode.sourceSpan.startByte
      || episode.labelSpan.endByte > episode.sourceSpan.endByte
      || !Array.isArray(episode.scenes)) return false;
    for (const scene of episode.scenes) {
      if (!exactKeys(scene, SCENE_KEYS)
        || scene.sceneIndex !== expectedSceneIndex
        || scene.episodeIndex !== episode.episodeIndex
        || typeof scene.originalLabel !== 'string' || !scene.originalLabel
        || !validSpan(scene.labelSpan, normalizedByteLength)
        || !validSpan(scene.sourceSpan, normalizedByteLength)
        || scene.sourceSpan.startByte < episode.sourceSpan.startByte
        || scene.sourceSpan.endByte > episode.sourceSpan.endByte
        || scene.labelSpan.startByte < scene.sourceSpan.startByte
        || scene.labelSpan.endByte > scene.sourceSpan.endByte) return false;
      expectedSceneIndex += 1;
    }
  }
  return expectedSceneIndex > 1;
};

const validDocument = (document, expectedProjectId) => {
  if (!exactKeys(document, DOCUMENT_KEYS)
    || document.version !== SCREENPLAY_PIPELINE_STATE_VERSION
    || document.layoutVersion !== 4
    || document.projectId !== expectedProjectId
    || !['ready', 'frozen'].includes(document.phase)
    || typeof document.sourceFilename !== 'string' || !document.sourceFilename
    || document.sourceFilename.includes('/') || document.sourceFilename.includes('\\')
    || !/\.(?:md|txt)$/iu.test(document.sourceFilename)
    || typeof document.normalizedText !== 'string' || document.normalizedText.includes('\r')
    || !Number.isSafeInteger(document.normalizedByteLength)
    || document.normalizedByteLength !== Buffer.byteLength(document.normalizedText, 'utf8')
    || typeof document.sourceFingerprint !== 'string'
    || document.sourceFingerprint !== sourceFingerprintFor(document.sourceFilename, document.normalizedText)
    || !validTimestamp(document.createdAt) || !validTimestamp(document.updatedAt)
    || (document.phase === 'ready' ? document.sourceFrozenAt !== null : !validTimestamp(document.sourceFrozenAt))) {
    return false;
  }
  return validEpisodes(document.episodes, document.normalizedByteLength);
};

const publicStatus = (document) => Object.freeze({
  projectId: document.projectId,
  layoutVersion: document.layoutVersion,
  phase: document.phase,
  sourceFingerprint: document.sourceFingerprint,
  sourceFrozenAt: document.sourceFrozenAt,
  normalizedByteLength: document.normalizedByteLength,
  episodes: structuredClone(document.episodes),
  createdAt: document.createdAt,
  updatedAt: document.updatedAt
});

export const writeScreenplayPipelineState = async (projectRoot, document) => {
  const target = screenplayPipelineStatePath(projectRoot);
  await mkdir(dirname(target), { recursive: true });
  await writeJsonFileAtomic(target, document);
  return publicStatus(document);
};

export const readScreenplayPipelineState = async (projectRoot, expectedProjectId) => {
  const target = screenplayPipelineStatePath(projectRoot);
  let document;
  try {
    document = JSON.parse(await readFile(target, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') fail('SCREENPLAY_NOT_PREPARED', '项目尚未导入可运行的规范化剧本');
    fail('SCREENPLAY_STATE_INVALID', '规范化剧本状态无法读取', error);
  }
  if (!validDocument(document, expectedProjectId)) {
    fail('SCREENPLAY_STATE_INVALID', '规范化剧本状态字段无效');
  }
  return Object.freeze({ document, status: publicStatus(document) });
};

export const inspectScreenplayPipelineState = async (projectRoot, expectedProjectId) => {
  try {
    return await readScreenplayPipelineState(projectRoot, expectedProjectId);
  } catch (error) {
    if (error?.code === 'SCREENPLAY_NOT_PREPARED') return null;
    throw error;
  }
};

export const screenplaySourceIsFrozen = async (projectRoot, expectedProjectId) => (
  (await inspectScreenplayPipelineState(projectRoot, expectedProjectId))?.document.phase === 'frozen'
);
