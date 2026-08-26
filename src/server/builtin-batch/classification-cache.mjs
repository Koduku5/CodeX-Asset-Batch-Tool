import { lstat, readFile, rm } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';

import { resolveProjectScreenplayRoot } from '../project-storage/layout.mjs';
import { createPromptBranchClassificationSession } from '../prompt-branch-classification.mjs';
import { classificationCheckpointPath } from '../prompt-branch-classification/recovery.mjs';
import { writeJsonFileAtomic } from '../storage/atomic-json-file.mjs';

const isInside = (root, target) => {
  const offset = relative(root, target);
  return Boolean(offset) && offset !== '..' && !offset.startsWith(`..${sep}`) && !isAbsolute(offset);
};

export function createClassificationCacheActions({
  withProjectWrite,
  readPreset,
  resolveProjectRoot,
  materializeProjectRuntime,
  createClassificationSession = createPromptBranchClassificationSession,
  fail
}) {
  const resolveCheckpoint = async (projectId) => {
    const projectRoot = await resolveProjectRoot(projectId);
    const cacheRoot = await resolveProjectScreenplayRoot(projectRoot, { create: true });
    const checkpoint = classificationCheckpointPath(cacheRoot);
    if (!isInside(projectRoot, checkpoint)) fail('PROJECT_ROOT_UNSAFE', '提示词分支缓存路径不安全', { status: 409 });
    return { projectRoot, checkpoint };
  };

  const hasClassificationCache = async ({ projectId }) => {
    const { checkpoint } = await resolveCheckpoint(projectId);
    try {
      await lstat(checkpoint);
      return true;
    } catch (error) {
      if (error?.code === 'ENOENT') return false;
      throw error;
    }
  };

  const invalidateClassificationCache = ({ projectId }) => withProjectWrite(projectId, async () => {
    const preset = await readPreset({ projectId });
    if (!preset) fail('BUILTIN_PRESET_REQUIRED', '请先保存当前内置出图批次', { status: 409 });
    const projectRoot = await resolveProjectRoot(projectId);
    const cacheRoot = await resolveProjectScreenplayRoot(projectRoot, { create: true });
    const target = classificationCheckpointPath(cacheRoot);
    if (!isInside(projectRoot, target)) fail('PROJECT_ROOT_UNSAFE', '提示词分支缓存路径不安全', { status: 409 });
    let info;
    try { info = await lstat(target); } catch (error) {
      if (error?.code === 'ENOENT') return { invalidatedCount: 0, enabledSheets: [...preset.enabledSheets] };
      throw error;
    }
    if (!info.isFile() || info.isSymbolicLink() || info.size > 64 * 1024 * 1024) {
      fail('CLASSIFICATION_CACHE_UNSAFE', '提示词分支缓存文件不安全', { status: 409 });
    }
    let document;
    try { document = JSON.parse(await readFile(target, 'utf8')); } catch {
      await rm(target, { force: true });
      return { invalidatedCount: 0, enabledSheets: [...preset.enabledSheets] };
    }
    if (document?.version !== 2 || !Array.isArray(document.items)) {
      await rm(target, { force: true });
      return { invalidatedCount: 0, enabledSheets: [...preset.enabledSheets] };
    }
    const selected = new Set(preset.enabledSheets);
    const retained = document.items.filter((item) => !selected.has(String(item?.key ?? '').split(':', 1)[0]));
    const invalidatedCount = document.items.length - retained.length;
    await writeJsonFileAtomic(target, { ...document, items: retained });
    return { invalidatedCount, enabledSheets: [...preset.enabledSheets] };
  });

  const tryReuseClassification = ({ projectId, signal = null }) => withProjectWrite(projectId, async () => {
    const { projectRoot, checkpoint } = await resolveCheckpoint(projectId);
    try {
      await lstat(checkpoint);
    } catch (error) {
      if (error?.code === 'ENOENT') return { reused: false, pendingCount: null };
      throw error;
    }
    const materialized = await materializeProjectRuntime({ projectId, projectRoot });
    const session = await createClassificationSession(projectRoot, {
      softwareScriptsRoot: materialized?.scriptsRoot,
      signal
    });
    const pendingCount = session.pendingPages.length + session.pendingReferenceAnalyses.length;
    if (pendingCount > 0) {
      await session.rollback();
      return { reused: false, pendingCount };
    }
    const committed = await session.commit();
    return { reused: true, pendingCount: 0, processedCount: committed.processedCount };
  });

  return Object.freeze({
    invalidateClassificationCache,
    hasClassificationCache,
    tryReuseClassification
  });
}
