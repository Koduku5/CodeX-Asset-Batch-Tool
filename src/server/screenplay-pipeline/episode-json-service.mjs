import {
  lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, rmdir, unlink
} from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { writeJsonFileAtomic } from '../storage/atomic-json-file.mjs';
import {
  captureFileIdentity,
  moveDirectoryNoReplace
} from '../../../engine/scripts/lib/exact-namespace.mjs';
import { fail, screenplayPipelinePaths } from './contracts.mjs';

const sourceSlice = (normalizedText, { startByte, endByte }) => (
  new TextDecoder('utf-8', { fatal: true })
    .decode(Buffer.from(normalizedText, 'utf8').subarray(startByte, endByte))
);

const pathInside = (root, target, { allowRoot = false } = {}) => {
  const offset = relative(root, target);
  if (!offset) return allowRoot;
  return offset !== '..' && !offset.startsWith(`..${sep}`) && !isAbsolute(offset);
};

const unsafePath = (message, cause = null) => (
  fail('SCREENPLAY_EPISODE_JSON_UNSAFE', message, cause)
);

const lstatOptional = async (target) => {
  try {
    return await lstat(target);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
};

const ensureSafeEpisodeDirectory = async (projectRoot, directory) => {
  const root = resolve(projectRoot);
  const target = resolve(directory);
  if (!pathInside(root, target)) unsafePath('单集 JSON 目录越出项目根');
  let rootInfo;
  let canonicalRoot;
  try {
    rootInfo = await lstat(root);
    canonicalRoot = await realpath(root);
  } catch (error) {
    unsafePath('项目根无法安全解析', error);
  }
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) {
    unsafePath('项目根不是安全普通目录');
  }
  let cursor = root;
  for (const segment of relative(root, target).split(sep).filter(Boolean)) {
    cursor = join(cursor, segment);
    let info = await lstatOptional(cursor);
    if (info === null) {
      try {
        await mkdir(cursor);
      } catch (error) {
        if (error?.code !== 'EEXIST') unsafePath('单集 JSON 目录无法安全创建', error);
      }
      info = await lstatOptional(cursor);
    }
    if (!info?.isDirectory() || info.isSymbolicLink()) {
      unsafePath('单集 JSON 目录链包含符号链接、junction 或非目录节点');
    }
  }
  let canonicalDirectory;
  try {
    canonicalDirectory = await realpath(target);
  } catch (error) {
    unsafePath('单集 JSON 目录无法安全解析', error);
  }
  if (!pathInside(canonicalRoot, canonicalDirectory)) {
    unsafePath('单集 JSON 目录真实路径越出项目根');
  }
  return canonicalDirectory;
};

export const createEpisodeJsonDocument = (document, episode) => ({
  version: 1,
  kind: 'screenplay-episode',
  sourceFingerprint: document.sourceFingerprint,
  sourceManifest: structuredClone(document.sourceManifest),
  episodeIndex: episode.episodeIndex,
  originalLabel: episode.originalLabel,
  sourceSpan: structuredClone(episode.sourceSpan),
  text: sourceSlice(document.normalizedText, episode.sourceSpan),
  scenes: episode.scenes.map((scene) => ({
    sceneIndex: scene.sceneIndex,
    originalLabel: scene.originalLabel,
    sourceSpan: structuredClone(scene.sourceSpan),
    text: sourceSlice(document.normalizedText, scene.sourceSpan)
  }))
});

const episodeFilename = (episodeIndex) => (
  `第${String(episodeIndex).padStart(4, '0')}集.json`
);

const readExisting = async (target) => {
  let info;
  try {
    info = await lstat(target);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  if (!info.isFile() || info.isSymbolicLink() || info.size < 1 || info.size > 8 * 1024 * 1024) {
    fail('SCREENPLAY_EPISODE_JSON_INVALID', '单集 JSON 不是安全的有界普通文件');
  }
  try {
    return JSON.parse(await readFile(target, 'utf8'));
  } catch (error) {
    fail('SCREENPLAY_EPISODE_JSON_INVALID', '单集 JSON 无法读取', error);
  }
};

const inspectInstalledDirectory = async ({ projectRoot, directory, expected }) => {
  const info = await lstatOptional(directory);
  if (info === null) return 'absent';
  if (!info.isDirectory() || info.isSymbolicLink()) {
    unsafePath('单集 JSON 目录链包含符号链接、junction 或非目录节点');
  }
  const canonicalDirectory = await ensureSafeEpisodeDirectory(projectRoot, directory);
  const entries = await readdir(canonicalDirectory, { withFileTypes: true });
  if (entries.length === 0) return 'empty';
  const expectedNames = new Set(expected.map(({ filename }) => filename));
  if (entries.length !== expectedNames.size || entries.some((entry) => (
    !entry.isFile() || entry.isSymbolicLink() || !expectedNames.has(entry.name)
  ))) {
    fail('SCREENPLAY_EPISODE_JSON_CONFLICT', '单集 JSON 目录包含计划外或不安全的文件');
  }
  for (const item of expected) {
    const installed = await readExisting(join(canonicalDirectory, item.filename));
    if (!isDeepStrictEqual(installed, item.document)) {
      fail('SCREENPLAY_EPISODE_JSON_CONFLICT', `第 ${item.episodeIndex} 集 JSON 与规范化剧本不一致`);
    }
  }
  return 'exact';
};

const removePrivateStage = async (projectRoot, stage) => {
  if (stage === null || !pathInside(resolve(projectRoot), resolve(stage))) return;
  const info = await lstatOptional(stage).catch(() => null);
  if (info === null) return;
  if (info.isSymbolicLink()) {
    await unlink(stage).catch(() => {});
    return;
  }
  if (info.isDirectory()) await rm(stage, { recursive: true, force: true }).catch(() => {});
};

export const materializeEpisodeJsonDocuments = async ({
  projectRoot, document, maybeFault = async () => {}
} = {}) => {
  if (typeof projectRoot !== 'string' || !projectRoot
    || typeof document?.normalizedText !== 'string'
    || typeof document?.sourceFingerprint !== 'string'
    || !Array.isArray(document?.sourceManifest)
    || !Array.isArray(document?.episodes) || document.episodes.length === 0
    || typeof maybeFault !== 'function') {
    fail('SCREENPLAY_EPISODE_JSON_INPUT_INVALID', '单集 JSON 缺少规范化剧本输入');
  }
  const directory = screenplayPipelinePaths(projectRoot).episodeOriginals;
  const parent = dirname(directory);
  await ensureSafeEpisodeDirectory(projectRoot, parent);
  const expected = document.episodes.map((episode) => ({
    episodeIndex: episode.episodeIndex,
    filename: episodeFilename(episode.episodeIndex),
    document: createEpisodeJsonDocument(document, episode)
  }));
  if (await inspectInstalledDirectory({ projectRoot, directory, expected }) === 'exact') {
    return Object.freeze({ completed: document.episodes.length, total: document.episodes.length });
  }

  let stage = await mkdtemp(join(resolve(projectRoot), '.ep-json-'));
  try {
    const canonicalStage = await ensureSafeEpisodeDirectory(projectRoot, stage);
    for (const item of expected) {
      await writeJsonFileAtomic(join(canonicalStage, item.filename), item.document);
    }
    await maybeFault('episode_json_before_publish');
    await ensureSafeEpisodeDirectory(projectRoot, parent);
    const publishState = await inspectInstalledDirectory({ projectRoot, directory, expected });
    if (publishState === 'exact') return Object.freeze({
      completed: document.episodes.length, total: document.episodes.length
    });
    if (publishState === 'empty') {
      try {
        await rmdir(directory);
      } catch (error) {
        unsafePath('单集 JSON 空目录在发布前发生变化', error);
      }
    }
    const [stageInfo, parentInfo] = await Promise.all([
      lstat(canonicalStage, { bigint: true }),
      lstat(parent, { bigint: true })
    ]);
    if (!stageInfo.isDirectory() || stageInfo.isSymbolicLink()
      || !parentInfo.isDirectory() || parentInfo.isSymbolicLink()) {
      unsafePath('单集 JSON 发布对象或父目录身份无效');
    }
    await maybeFault('episode_json_after_parent_identity_before_publish');
    try {
      await moveDirectoryNoReplace(canonicalStage, directory, {
        root: resolve(projectRoot),
        expectedIdentity: process.platform === 'win32' ? captureFileIdentity(stageInfo) : null,
        expectedTargetParentIdentity: process.platform === 'win32'
          ? captureFileIdentity(parentInfo)
          : null
      });
      stage = null;
    } catch (error) {
      unsafePath('单集 JSON 私有快照无法原子安装', error);
    }
    const installedState = await inspectInstalledDirectory({ projectRoot, directory, expected });
    if (installedState !== 'exact') {
      fail('SCREENPLAY_EPISODE_JSON_CONFLICT', '单集 JSON 私有快照安装后不完整');
    }
  } finally {
    await removePrivateStage(projectRoot, stage);
  }
  return Object.freeze({ completed: document.episodes.length, total: document.episodes.length });
};
