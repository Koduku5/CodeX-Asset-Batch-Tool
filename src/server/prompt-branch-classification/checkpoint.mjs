import { createHash } from 'node:crypto';
import { lstat, readFile, rm } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';

import { writeJsonFileAtomic } from '../storage/atomic-json-file.mjs';
import { exactKeys, fail } from './contracts.mjs';

const CHECKPOINT_VERSION = 1;
const MAX_CHECKPOINT_BYTES = 64 * 1024 * 1024;

const outside = (root, candidate) => {
  const offset = relative(root, candidate);
  return offset === '..' || offset.startsWith(`..${sep}`) || isAbsolute(offset);
};

const lstatOrNull = async (target) => {
  try {
    return await lstat(target);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
};

const assertPlain = async (root, target, kind) => {
  if (outside(root, target)) fail('UNSAFE_PROJECT_PATH', '提示词分支分类断点路径越出项目根');
  const offset = relative(root, target);
  let cursor = root;
  for (const part of offset ? offset.split(sep) : []) {
    cursor = resolve(cursor, part);
    const info = await lstatOrNull(cursor);
    if (info === null || info.isSymbolicLink()) {
      fail('UNSAFE_PROJECT_PATH', '提示词分支分类断点路径不安全');
    }
  }
  const info = await lstatOrNull(target);
  if (kind === 'file' && !info?.isFile()) fail('UNSAFE_PROJECT_PATH', '提示词分支分类断点不是普通文件');
  if (kind === 'directory' && !info?.isDirectory()) fail('UNSAFE_PROJECT_PATH', '提示词分支分类断点目录不可用');
  return info;
};

const makeClassificationInputFingerprint = (catalogApi, semanticItems) => createHash('sha256')
  .update(JSON.stringify({
    catalogFingerprint: catalogApi.catalogFingerprint,
    conditionRegistryFingerprint: catalogApi.conditionRegistryFingerprint,
    items: semanticItems
  }), 'utf8')
  .digest('hex');

async function loadClassificationCheckpoint({
  projectRoot,
  target,
  inputFingerprint,
  catalogFingerprint,
  conditionRegistryFingerprint,
  pages,
  validateAssignments,
  onProgress
}) {
  const results = new Map();
  const initialInfo = await lstatOrNull(target);
  if (initialInfo === null) return results;
  const info = await assertPlain(projectRoot, target, 'file');
  let document = false;
  if (info.size > 0 && info.size <= MAX_CHECKPOINT_BYTES) {
    try { document = JSON.parse(await readFile(target, 'utf8')); } catch { /* invalid below */ }
  }
  let valid = exactKeys(document, [
    'version', 'inputFingerprint', 'catalogFingerprint', 'conditionRegistryFingerprint', 'results'
  ])
    && document.version === CHECKPOINT_VERSION
    && document.inputFingerprint === inputFingerprint
    && document.catalogFingerprint === catalogFingerprint
    && document.conditionRegistryFingerprint === conditionRegistryFingerprint
    && Array.isArray(document.results);
  if (valid) {
    try {
      for (const saved of document.results) {
        if (!exactKeys(saved, ['page', 'assignments'])
          || !Number.isInteger(saved.page)
          || results.has(saved.page)) {
          fail('INVALID_CLASSIFICATION_CHECKPOINT', '提示词分支分类断点页无效');
        }
        const page = pages.find((candidate) => candidate.page === saved.page);
        if (!page) fail('INVALID_CLASSIFICATION_CHECKPOINT', '提示词分支分类断点超出当前分页');
        results.set(saved.page, validateAssignments(page, saved.assignments));
      }
    } catch {
      valid = false;
      results.clear();
    }
  }
  if (!valid) {
    await rm(target, { force: true });
    onProgress('上次提示词分支断点与当前输入不一致，已重新开始判断');
  } else if (results.size) {
    onProgress(`已恢复 ${results.size}/${pages.length} 项提示词分支判断断点`);
  }
  return results;
}

async function writeClassificationCheckpoint({
  projectRoot,
  target,
  token,
  inputFingerprint,
  catalogFingerprint,
  conditionRegistryFingerprint,
  results
}) {
  await assertPlain(projectRoot, resolve(target, '..'), 'directory');
  await writeJsonFileAtomic(target, {
    version: CHECKPOINT_VERSION,
    inputFingerprint,
    catalogFingerprint,
    conditionRegistryFingerprint,
    results: [...results.entries()]
      .sort(([left], [right]) => left - right)
      .map(([page, assignments]) => ({ page, assignments }))
  }, { createToken: () => token });
}

export async function createClassificationCheckpointStore({
  projectRoot,
  target,
  token,
  catalogApi,
  semanticItems,
  pages,
  validateAssignments,
  onProgress
}) {
  const inputFingerprint = makeClassificationInputFingerprint(catalogApi, semanticItems);
  const results = await loadClassificationCheckpoint({
    projectRoot,
    target,
    inputFingerprint,
    catalogFingerprint: catalogApi.catalogFingerprint,
    conditionRegistryFingerprint: catalogApi.conditionRegistryFingerprint,
    pages,
    validateAssignments,
    onProgress
  });
  let tail = Promise.resolve();
  const save = (page, assignments) => {
    const operation = tail.then(async () => {
      const next = new Map(results);
      next.set(page.page, assignments);
      await writeClassificationCheckpoint({
        projectRoot,
        target,
        token,
        inputFingerprint,
        catalogFingerprint: catalogApi.catalogFingerprint,
        conditionRegistryFingerprint: catalogApi.conditionRegistryFingerprint,
        results: next
      });
      results.set(page.page, assignments);
      return assignments;
    });
    tail = operation.catch(() => {});
    return operation;
  };
  return Object.freeze({ results, save, wait: () => tail });
}
