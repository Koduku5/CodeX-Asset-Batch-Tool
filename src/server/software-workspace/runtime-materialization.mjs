import { randomUUID } from 'node:crypto';
import { readdir, rename, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import { fail } from './contracts.mjs';
import {
  assertPathInside,
  assertSafeTargetChain,
  assertTreeHasNoReparsePoints,
  lstatOrNull
} from './path-safety.mjs';
import {
  buildTreeManifest,
  copySafeTree,
  sameTreeManifest
} from './shared-assets.mjs';
import { migrateProjectScreenplayStorage } from '../project-storage/screenplay-migration.mjs';


const treeLimits = ({ maxRuntimeFiles, maxRuntimeBytes }) => ({
  files: 0,
  bytes: 0,
  maxFiles: maxRuntimeFiles,
  maxBytes: maxRuntimeBytes
});

const REPLACEMENT_TOKEN = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

export async function recoverDirectoryReplacement(context, targetRoot, label) {
  const { softwareRoot } = context;
  assertPathInside(softwareRoot, targetRoot, label);
  const parentRoot = dirname(targetRoot);
  await assertSafeTargetChain(softwareRoot, parentRoot, `${label} 的父目录`);
  const targetName = basename(targetRoot);
  const stagePattern = new RegExp(`^${targetName.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}\\.stage-${REPLACEMENT_TOKEN}$`, 'u');
  const backupPattern = new RegExp(`^${targetName.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}\\.backup-${REPLACEMENT_TOKEN}$`, 'u');
  const entries = await readdir(parentRoot, { withFileTypes: true });
  const stageRoots = [];
  const backupRoots = [];
  for (const entry of entries) {
    const collection = stagePattern.test(entry.name)
      ? stageRoots
      : backupPattern.test(entry.name) ? backupRoots : null;
    if (!collection) continue;
    const candidate = join(parentRoot, entry.name);
    assertPathInside(softwareRoot, candidate, `${label} 恢复目录`);
    const info = await lstatOrNull(candidate);
    if (!info?.isDirectory() || info.isSymbolicLink()) {
      fail('RUNTIME_RECOVERY_REQUIRED', `${label} 的崩溃恢复目录不安全：${entry.name}`);
    }
    await assertTreeHasNoReparsePoints(candidate, `${label}/${entry.name}`);
    collection.push(candidate);
  }

  let targetInfo = await lstatOrNull(targetRoot);
  if (targetInfo?.isSymbolicLink() || (targetInfo && !targetInfo.isDirectory())) {
    fail('INVALID_RUNTIME_DIRECTORY', `${label} 不是普通目录`);
  }
  if (!targetInfo && backupRoots.length > 1) {
    fail('RUNTIME_RECOVERY_REQUIRED', `${label} 存在多个备份，无法安全选择自动恢复版本`);
  }
  if (!targetInfo && backupRoots.length === 1) {
    await rename(backupRoots[0], targetRoot);
    backupRoots.length = 0;
    targetInfo = await lstatOrNull(targetRoot);
  }
  for (const stageRoot of stageRoots) await rm(stageRoot, { recursive: true, force: true });
  if (targetInfo) {
    for (const backupRoot of backupRoots) await rm(backupRoot, { recursive: true, force: true });
  }
  return Object.freeze({ recovered: Boolean(targetInfo), removedStages: stageRoots.length });
}

export async function replaceDirectory(context, sourceRoot, targetRoot, label, {
  expectedTargetManifest = null,
  sourceManifest = null
} = {}) {
  const { softwareRoot } = context;
  assertPathInside(softwareRoot, targetRoot, label);
  await assertSafeTargetChain(softwareRoot, dirname(targetRoot), `${label} 的父目录`);
  await recoverDirectoryReplacement(context, targetRoot, label);
  const stageRoot = `${targetRoot}.stage-${randomUUID()}`;
  const backupRoot = `${targetRoot}.backup-${randomUUID()}`;
  let hasBackup = false;
  try {
    await copySafeTree(sourceRoot, stageRoot, label, treeLimits(context));
    if (sourceManifest) {
      const stagedSourceManifest = await buildTreeManifest(
        stageRoot,
        `${label} 临时目录`,
        treeLimits(context)
      );
      if (!sameTreeManifest(stagedSourceManifest, sourceManifest)) {
        fail('SOURCE_CHANGED_DURING_COPY', `${label} 的来源在复制期间发生变化`);
      }
    }
    const current = await lstatOrNull(targetRoot);
    if (current === null && expectedTargetManifest) return false;
    if (current !== null) {
      await assertSafeTargetChain(softwareRoot, targetRoot, label);
      if (!current.isDirectory()) fail('INVALID_RUNTIME_DIRECTORY', `${label} 不是普通目录`);
      await rename(targetRoot, backupRoot);
      hasBackup = true;
      if (expectedTargetManifest) {
        const actualTargetManifest = await buildTreeManifest(
          backupRoot,
          `${label} 待替换目录`,
          treeLimits(context)
        );
        if (!sameTreeManifest(actualTargetManifest, expectedTargetManifest)) {
          await rename(backupRoot, targetRoot);
          hasBackup = false;
          return false;
        }
      }
    }
    try {
      await rename(stageRoot, targetRoot);
    } catch (error) {
      if (hasBackup) {
        await rename(backupRoot, targetRoot);
        hasBackup = false;
      }
      throw error;
    }
    if (hasBackup) {
      await rm(backupRoot, { recursive: true, force: true });
      hasBackup = false;
    }
    return true;
  } finally {
    if (await lstatOrNull(stageRoot)) await rm(stageRoot, { recursive: true, force: true });
    if (hasBackup && await lstatOrNull(backupRoot) && !(await lstatOrNull(targetRoot))) {
      try {
        await rename(backupRoot, targetRoot);
        hasBackup = false;
      } catch {
        // Preserve the only known-good runtime snapshot for next-start recovery.
      }
    }
    if (await lstatOrNull(backupRoot) && await lstatOrNull(targetRoot)) {
      await rm(backupRoot, { recursive: true, force: true });
    }
  }
}

async function targetManifest(context, targetRoot, label) {
  await recoverDirectoryReplacement(context, targetRoot, label);
  const info = await lstatOrNull(targetRoot);
  if (info === null) return null;
  await assertSafeTargetChain(context.softwareRoot, targetRoot, label);
  if (!info.isDirectory()) fail('INVALID_RUNTIME_DIRECTORY', `${label} 不是普通目录`);
  return buildTreeManifest(targetRoot, label, treeLimits(context));
}

export async function materializeProjectRuntime(context, project) {
  const { projectId, projectRoot } = project;
  const engineScriptsRoot = join(context.engineRoot, 'scripts');
  const scriptsSourceManifest = await buildTreeManifest(
    engineScriptsRoot,
    'engineRoot/scripts',
    treeLimits(context)
  );
  const assetsSourceManifest = await buildTreeManifest(
    context.sharedAssetsRoot,
    'sharedAssetsRoot',
    treeLimits(context)
  );
  const scriptsRoot = join(projectRoot, 'scripts');
  const assetsRoot = join(projectRoot, 'assets');

  const scriptsTargetManifest = await targetManifest(context, scriptsRoot, `项目 ${projectId}/scripts`);
  if (!sameTreeManifest(scriptsSourceManifest, scriptsTargetManifest)) {
    await replaceDirectory(context, engineScriptsRoot, scriptsRoot, `项目 ${projectId}/scripts`, {
      expectedTargetManifest: scriptsTargetManifest,
      sourceManifest: scriptsSourceManifest
    });
  }
  const assetsTargetManifest = await targetManifest(context, assetsRoot, `项目 ${projectId}/assets`);
  if (!sameTreeManifest(assetsSourceManifest, assetsTargetManifest)) {
    await replaceDirectory(context, context.sharedAssetsRoot, assetsRoot, `项目 ${projectId}/assets`, {
      expectedTargetManifest: assetsTargetManifest,
      sourceManifest: assetsSourceManifest
    });
  }
  await migrateProjectScreenplayStorage(projectRoot);
  return Object.freeze({ projectId, projectRoot, scriptsRoot, assetsRoot });
}
