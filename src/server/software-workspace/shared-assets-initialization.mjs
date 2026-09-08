import { randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fail } from './contracts.mjs';
import { assertPathInside, assertSafeTargetChain, lstatOrNull } from './path-safety.mjs';
import { buildTreeManifest, copySafeTree, makeLegacyPromptCatalogManifest, readTreeManifest, sameTreeManifest, writeTreeManifest } from './shared-assets.mjs';
import { recoverDirectoryReplacement, replaceDirectory } from './runtime-materialization.mjs';
import { renameWithRetry } from './rename-retry.mjs';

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
  // A new required task must also become available in customized installations.
  // Seed only this missing file; never replace custom prompts or claim that their
  // entire directory now matches the bundled source manifest.
  const narrativePath = '剧本资产分析/剧情事件.md';
  const target = join(workspace.sharedAssetsRoot, narrativePath);
  if (engineAssetsManifest.entries.some((entry) => entry.path === narrativePath && entry.type === 'file')
    && !(await lstatOrNull(target))) {
    await assertSafeTargetChain(workspace.softwareRoot, target, '剧情事件提示词');
    await mkdir(dirname(target), { recursive: true });
    await assertSafeTargetChain(workspace.softwareRoot, target, '剧情事件提示词');
    try {
      await copySafeTree(join(engineAssetsRoot, narrativePath), target, '剧情事件提示词', {
        files: 0, bytes: 0, maxFiles: workspace.maxRuntimeFiles, maxBytes: workspace.maxRuntimeBytes
      });
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }
  }
  return workspace.paths;
};
