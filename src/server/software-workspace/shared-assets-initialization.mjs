import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fail } from './contracts.mjs';
import { assertPathInside, assertSafeTargetChain, lstatOrNull } from './path-safety.mjs';
import { buildTreeManifest, copySafeTree, makeLegacyPromptCatalogManifest, readTreeManifest, sameTreeManifest, writeTreeManifest } from './shared-assets.mjs';
import { recoverDirectoryReplacement, replaceDirectory } from './runtime-materialization.mjs';
import { renameWithRetry } from './rename-retry.mjs';
import { initializeScreenplayPrompts } from './screenplay-prompts-initialization.mjs';

export const initializeSharedAssets = async (workspace) => {
  const engineAssetsRoot = join(workspace.engineRoot, 'assets');
  const engineAssetsManifest = await buildTreeManifest(engineAssetsRoot, 'engineRoot/assets', {
    files: 0,
    bytes: 0,
    maxFiles: workspace.maxRuntimeFiles,
    maxBytes: workspace.maxRuntimeBytes
  });
  await recoverDirectoryReplacement(workspace, workspace.sharedAssetsRoot, 'sharedAssetsRoot');
  const sharedAssetsInfo = await lstatOrNull(workspace.sharedAssetsRoot);
  if (sharedAssetsInfo === null) {
    const stagingRoot = join(workspace.workspaceRoot, `.shared-assets-${randomUUID()}`);
    assertPathInside(workspace.softwareRoot, stagingRoot, 'shared-assets 临时目录');
    try {
      await copySafeTree(engineAssetsRoot, stagingRoot, 'engineRoot/assets', {
        files: 0,
        bytes: 0,
        maxFiles: workspace.maxRuntimeFiles,
        maxBytes: workspace.maxRuntimeBytes
      });
      const stagingManifest = await buildTreeManifest(stagingRoot, 'shared-assets 临时目录', {
        files: 0,
        bytes: 0,
        maxFiles: workspace.maxRuntimeFiles,
        maxBytes: workspace.maxRuntimeBytes
      });
      if (!sameTreeManifest(stagingManifest, engineAssetsManifest)) {
        fail('SOURCE_CHANGED_DURING_COPY', 'engineRoot/assets 在复制期间发生变化');
      }
      try {
        await renameWithRetry(stagingRoot, workspace.sharedAssetsRoot);
      } catch (error) {
        if ((error?.code === 'EEXIST' || error?.code === 'ENOTEMPTY') && await lstatOrNull(workspace.sharedAssetsRoot)) {
          // Another initializer completed the same first-run snapshot.
        } else {
          throw error;
        }
      }
    } finally {
      if (await lstatOrNull(stagingRoot)) await rm(stagingRoot, { recursive: true, force: true });
    }
  }
  await assertSafeTargetChain(workspace.softwareRoot, workspace.sharedAssetsRoot, 'sharedAssetsRoot');
  const sharedAssetsManifest = await buildTreeManifest(workspace.sharedAssetsRoot, 'sharedAssetsRoot', {
    files: 0,
    bytes: 0,
    maxFiles: workspace.maxRuntimeFiles,
    maxBytes: workspace.maxRuntimeBytes
  });
  const recordedManifest = await readTreeManifest(workspace.sharedAssetsManifestPath);
  if (sameTreeManifest(sharedAssetsManifest, engineAssetsManifest)) {
    if (!sameTreeManifest(recordedManifest, engineAssetsManifest)) {
      await writeTreeManifest(workspace.softwareRoot, workspace.sharedAssetsManifestPath, engineAssetsManifest);
    }
    await initializeScreenplayPrompts(workspace, engineAssetsManifest, recordedManifest);
    return workspace.paths;
  }

  let safeSourceManifest = null;
  if (recordedManifest && sameTreeManifest(sharedAssetsManifest, recordedManifest)) {
    safeSourceManifest = recordedManifest;
  } else if (recordedManifest === null) {
    const legacyManifest = await makeLegacyPromptCatalogManifest(engineAssetsRoot, engineAssetsManifest);
    if (sameTreeManifest(sharedAssetsManifest, legacyManifest)) safeSourceManifest = legacyManifest;
  }
  if (safeSourceManifest) {
    const upgraded = await replaceDirectory(workspace, engineAssetsRoot, workspace.sharedAssetsRoot, 'sharedAssetsRoot', {
      expectedTargetManifest: safeSourceManifest,
      sourceManifest: engineAssetsManifest
    });
    if (upgraded) {
      await writeTreeManifest(workspace.softwareRoot, workspace.sharedAssetsManifestPath, engineAssetsManifest);
    }
  }
  await initializeScreenplayPrompts(workspace, engineAssetsManifest, recordedManifest);
  return workspace.paths;
};
