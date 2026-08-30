import { mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import { PROJECT_STORAGE_LAYOUT_VERSION } from '../../../engine/scripts/lib/project-storage-layout.mjs';
import { validateScreenplayManifest } from '../../../engine/scripts/lib/screenplay-manifest.mjs';
import { writeJsonFileAtomic } from '../storage/atomic-json-file.mjs';
import {
  SCREENPLAY_PIPELINE_OWNER,
  SCREENPLAY_PIPELINE_PROTOCOL_VERSION,
  fail,
  screenplayPipelinePaths
} from './contracts.mjs';
import { sourceFingerprintFor } from './source-document.mjs';

const DOCUMENT_KEYS = Object.freeze([
  'createdAt', 'episodes', 'layoutVersion', 'normalizedByteLength', 'normalizedText', 'owner',
  'phase', 'projectId', 'protocolVersion', 'sourceFilename', 'sourceFingerprint',
  'sourceFrozenAt', 'sourceManifest', 'updatedAt'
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
const validatePipelineManifest = (manifest) => validateScreenplayManifest(manifest, {
  protocolVersion: SCREENPLAY_PIPELINE_PROTOCOL_VERSION,
  owner: SCREENPLAY_PIPELINE_OWNER,
  supportedLayoutVersions: [PROJECT_STORAGE_LAYOUT_VERSION],
  expectedLayoutVersion: PROJECT_STORAGE_LAYOUT_VERSION
});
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
    || document.protocolVersion !== SCREENPLAY_PIPELINE_PROTOCOL_VERSION
    || document.layoutVersion !== PROJECT_STORAGE_LAYOUT_VERSION
    || document.owner !== SCREENPLAY_PIPELINE_OWNER
    || document.projectId !== expectedProjectId
    || !['ready', 'frozen'].includes(document.phase)
    || typeof document.sourceFilename !== 'string' || !document.sourceFilename
    || document.sourceFilename.includes('/') || document.sourceFilename.includes('\\')
    || !/\.(?:docx|md|txt)$/iu.test(document.sourceFilename)
    || typeof document.normalizedText !== 'string' || document.normalizedText.includes('\r')
    || !Number.isSafeInteger(document.normalizedByteLength)
    || document.normalizedByteLength !== Buffer.byteLength(document.normalizedText, 'utf8')
    || !Array.isArray(document.sourceManifest) || document.sourceManifest.length === 0
    || document.sourceManifest[0]?.name !== document.sourceFilename
    || typeof document.sourceFingerprint !== 'string'
    || document.sourceFingerprint !== sourceFingerprintFor(document.sourceManifest)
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
  sourceManifest: structuredClone(document.sourceManifest),
  sourceFrozenAt: document.sourceFrozenAt,
  normalizedByteLength: document.normalizedByteLength,
  normalizedText: document.normalizedText,
  episodes: structuredClone(document.episodes),
  createdAt: document.createdAt,
  updatedAt: document.updatedAt
});

export const writeScreenplayPipelineState = async (projectRoot, document) => {
  const target = screenplayPipelinePaths(projectRoot).readingProgress;
  await mkdir(dirname(target), { recursive: true });
  await writeJsonFileAtomic(target, document);
  return publicStatus(document);
};

export const writeInitialScreenplayPipelineState = async (projectRoot, document) => {
  const paths = screenplayPipelinePaths(projectRoot);
  const manifest = {
    protocolVersion: SCREENPLAY_PIPELINE_PROTOCOL_VERSION,
    layoutVersion: document.layoutVersion,
    owner: SCREENPLAY_PIPELINE_OWNER,
    sourceManifest: document.sourceManifest,
    createdAt: document.createdAt,
    updatedAt: document.updatedAt
  };
  validatePipelineManifest(manifest);
  await mkdir(dirname(paths.manifest), { recursive: true });
  await writeJsonFileAtomic(paths.manifest, manifest);
  return writeScreenplayPipelineState(projectRoot, document);
};

const readJsonIfPresent = async (target) => {
  try {
    return JSON.parse(await readFile(target, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
};

export const readScreenplayPipelineState = async (projectRoot, expectedProjectId) => {
  const paths = screenplayPipelinePaths(projectRoot);
  let document;
  let manifest;
  try {
    [document, manifest] = await Promise.all([
      readJsonIfPresent(paths.readingProgress),
      readJsonIfPresent(paths.manifest)
    ]);
  } catch (error) {
    fail('SCREENPLAY_STATE_INVALID', '规范化剧本状态无法读取', error);
  }
  if (document === null && manifest === null) {
    fail('SCREENPLAY_NOT_PREPARED', '项目尚未导入可运行的规范化剧本');
  }
  if (document === null || manifest === null) {
    fail('SCREENPLAY_STATE_INVALID', '剧本来源清单与阅读进度必须成对存在');
  }
  try {
    validatePipelineManifest(manifest);
  } catch (error) {
    fail('SCREENPLAY_STATE_INVALID', '剧本来源清单字段无效', error);
  }
  if (!validDocument(document, expectedProjectId)
    || JSON.stringify(document.sourceManifest) !== JSON.stringify(manifest.sourceManifest)) {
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
