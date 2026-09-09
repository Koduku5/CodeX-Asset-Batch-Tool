import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { fail } from './contracts.mjs';
import { CURRENT_EPISODE_SCHEMA_VERSION, episodeExtractionTasks } from './episode-candidate-schema.mjs';

const MAX_PROMPT_BYTES = 256 * 1024;
const DEFAULT_FILE_SYSTEM = Object.freeze({ lstat, open, realpath });
export const BUNDLED_SCREENPLAY_PROMPT_ROOT = fileURLToPath(new URL('../../../engine/assets/', import.meta.url));

const promptPath = (sharedAssetsRoot, task, category = null) => {
  if (typeof sharedAssetsRoot !== 'string' || !sharedAssetsRoot) {
    fail('SCREENPLAY_AGENT_PROMPT_INVALID', '剧本 Agent 提示资源根目录无效');
  }
  let segments;
  if (task === 'candidate' && category !== 'narrative' && episodeExtractionTasks(CURRENT_EPISODE_SCHEMA_VERSION).includes(category)) {
    segments = ['剧本资产分析', '候选提取', `${category}.md`];
  } else if (task === 'candidate' && category === 'narrative') {
    segments = ['剧本资产分析', '剧情事件.md'];

  } else if (task === 'episode_parent' && category === null) {
    segments = ['剧本资产分析', '单集主会话.md'];
  } else if (task === 'entity_visual_merge' && category === null) {
    segments = ['剧本资产分析', '实体视觉归并.md'];
  } else if (task === 'association_coverage' && category === null) {
    segments = ['剧本资产分析', '关联覆盖.md'];
  } else if (task === 'importance' && category === null) {
    segments = ['剧本资产分析', '剧情重要性.md'];
  } else if (task === 'production_note' && category === null) {
    segments = ['剧本资产分析', '制作说明.md'];
  } else if (task === 'world' && category === null) {
    segments = ['剧本资产分析', '世界观.md'];
  } else {
    fail('SCREENPLAY_AGENT_PROMPT_INVALID', '剧本 Agent 提示资源类型无效');
  }
  const root = resolve(sharedAssetsRoot);
  const target = resolve(root, ...segments);
  const offset = relative(root, target);
  if (!offset || offset === '..' || offset.startsWith(`..${sep}`) || isAbsolute(offset)) {
    fail('SCREENPLAY_AGENT_PROMPT_INVALID', '剧本 Agent 提示资源越出共享资源目录');
  }
  return { root, target, offset };
};

const stableStat = (left, right) => [
  'dev', 'ino', 'size', 'mtimeNs', 'ctimeNs', 'birthtimeNs'
].every((key) => left[key] === right[key]);

const inside = (root, target) => {
  const offset = relative(root, target);
  return offset !== '' && offset !== '..' && !offset.startsWith(`..${sep}`) && !isAbsolute(offset);
};

const unsafe = (message, cause = null) => fail('SCREENPLAY_AGENT_PROMPT_UNSAFE', message, cause);

const captureSafeChain = async ({ root, target, offset }, fileSystem) => {
  const snapshots = [];
  let canonicalRoot;
  try {
    const rootInfo = await fileSystem.lstat(root, { bigint: true });
    if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) {
      unsafe('剧本 Agent 提示资源根目录不是普通目录');
    }
    snapshots.push({ path: root, info: rootInfo });
    canonicalRoot = await fileSystem.realpath(root);
    let cursor = root;
    const segments = offset.split(sep);
    for (const [index, segment] of segments.entries()) {
      cursor = join(cursor, segment);
      const info = await fileSystem.lstat(cursor, { bigint: true });
      const final = index === segments.length - 1;
      if (info.isSymbolicLink()
        || (final ? !info.isFile() : !info.isDirectory())) {
        unsafe('剧本 Agent 提示路径中含链接或非普通条目');
      }
      snapshots.push({ path: cursor, info });
    }
    const canonicalTarget = await fileSystem.realpath(target);
    if (!inside(canonicalRoot, canonicalTarget)) {
      unsafe('剧本 Agent 提示的真实路径越出共享资源目录');
    }
  } catch (error) {
    if (error?.code === 'SCREENPLAY_AGENT_PROMPT_UNSAFE') throw error;
    fail('SCREENPLAY_AGENT_PROMPT_UNAVAILABLE', '剧本 Agent 提示文件不存在或无法读取', error);
  }
  return snapshots;
};

const sameChain = (left, right) => left.length === right.length && left.every((entry, index) => (
  entry.path === right[index].path && stableStat(entry.info, right[index].info)
));

const readBoundedHandle = async (handle) => {
  const buffer = Buffer.alloc(MAX_PROMPT_BYTES + 1);
  let offset = 0;
  while (offset < buffer.length) {
    const chunk = await handle.read(buffer, offset, buffer.length - offset, offset);
    if (chunk.bytesRead === 0) break;
    offset += chunk.bytesRead;
  }
  if (offset < 1 || offset > MAX_PROMPT_BYTES) {
    unsafe('剧本 Agent 提示必须是非空有界普通文件');
  }
  return buffer.subarray(0, offset);
};

export const readScreenplayAgentPrompt = async ({
  sharedAssetsRoot,
  task,
  category = null,
  fileSystem = DEFAULT_FILE_SYSTEM
}) => {
  if (!fileSystem || typeof fileSystem.lstat !== 'function'
    || typeof fileSystem.realpath !== 'function' || typeof fileSystem.open !== 'function') {
    throw new TypeError('fileSystem must provide lstat, realpath, and open');
  }
  const paths = promptPath(sharedAssetsRoot, task, category);
  const beforeChain = await captureSafeChain(paths, fileSystem);
  let handle = null;
  let bytes;
  try {
    handle = await fileSystem.open(
      paths.target,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)
    );
    const beforeRead = await handle.stat({ bigint: true });
    const bound = beforeChain.at(-1).info;
    if (!beforeRead.isFile() || !stableStat(bound, beforeRead)
      || beforeRead.size < 1n || beforeRead.size > BigInt(MAX_PROMPT_BYTES)) {
      unsafe('剧本 Agent 提示在打开前被替换');
    }
    const openedChain = await captureSafeChain(paths, fileSystem);
    if (!sameChain(beforeChain, openedChain)) {
      unsafe('剧本 Agent 提示路径在打开时发生变化');
    }
    bytes = await readBoundedHandle(handle);
    const afterRead = await handle.stat({ bigint: true });
    const afterChain = await captureSafeChain(paths, fileSystem);
    if (!stableStat(beforeRead, afterRead) || !sameChain(openedChain, afterChain)
      || !stableStat(afterRead, afterChain.at(-1).info)) {
      unsafe('剧本 Agent 提示在读取期间发生变化');
    }
  } catch (error) {
    if (error?.code === 'SCREENPLAY_AGENT_PROMPT_UNSAFE') throw error;
    fail('SCREENPLAY_AGENT_PROMPT_UNAVAILABLE', '剧本 Agent 提示文件无法安全读取', error);
  } finally {
    await handle?.close().catch(() => {});
  }
  let prompt;
  try {
    prompt = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (error) {
    fail('SCREENPLAY_AGENT_PROMPT_UNAVAILABLE', '剧本 Agent 提示不是有效 UTF-8 文本', error);
  }
  if (!prompt.trim()) {
    fail('SCREENPLAY_AGENT_PROMPT_UNAVAILABLE', '剧本 Agent 提示内容不能为空');
  }
  return prompt;
};
