import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { ensureCurrentProjectLayoutV4 } from '../project-storage/current-project-layout.mjs';
import { writeInitialScreenplayPipelineState } from '../screenplay-pipeline/state-store.mjs';
import { SOFTWARE_WORKSPACE_SCHEMA_VERSION, fail, sanitizeScreenplayFilename } from './contracts.mjs';
import { assertPathInside, lstatOrNull } from './path-safety.mjs';
import { createProjectEnvelope } from './project-envelope.mjs';
import { toPublicProject } from './project-metadata.mjs';
import { renameWithRetry } from './rename-retry.mjs';

export const createProjectDirectory = async (workspace, {
  normalizedName,
  projectId,
  projectRoot,
  projectIds,
  screenplay = null,
  seriesAssets = undefined
}) => {
  if (screenplay && (
    screenplay.document?.projectId !== projectId
    || !Array.isArray(screenplay.sources)
    || screenplay.sources.length === 0
    || screenplay.document?.sourceFilename !== screenplay.sources[0]?.filename
    || screenplay.sources.some((source) => (
      sanitizeScreenplayFilename(source?.filename) !== source.filename
      || !(source.buffer instanceof Uint8Array)
    ))
    || screenplay.sources.map((source) => source.filename).join('\0')
      !== screenplay.document?.sourceManifest?.map((source) => source.name).join('\0')
  )) {
    fail('INVALID_SCREENPLAY_PROJECT', '规范化剧本与目标项目不匹配');
  }
  if (projectIds.includes(projectId) || await lstatOrNull(projectRoot)) {
    fail('PROJECT_EXISTS', `项目“${normalizedName}”已经存在`);
  }
  if (projectIds.length >= workspace.maxProjects) {
    fail('PROJECT_LIMIT_REACHED', `项目数量不能超过 ${workspace.maxProjects}`);
  }
  const stagingRoot = join(workspace.projectsRoot, `.creating-${projectId}-${randomUUID()}`);
  assertPathInside(workspace.softwareRoot, stagingRoot, '项目临时目录');
  const createdAt = screenplay?.document.createdAt ?? workspace.clock().toISOString();
  const metadata = {
    schemaVersion: SOFTWARE_WORKSPACE_SCHEMA_VERSION,
    projectId,
    displayName: normalizedName,
    createdAt,
    ...(seriesAssets ? { seriesAssets } : {})
  };
  try {
    await mkdir(stagingRoot, { recursive: false });
    for (const directoryName of ['剧本', '输出']) {
      await mkdir(join(stagingRoot, directoryName), { recursive: false });
    }
    await createProjectEnvelope(stagingRoot, metadata);
    await ensureCurrentProjectLayoutV4(stagingRoot);
    if (screenplay) {
      for (const source of screenplay.sources) {
        await writeFile(join(stagingRoot, '剧本', source.filename), source.buffer, {
          flag: 'wx',
          mode: 0o600
        });
      }
      await writeInitialScreenplayPipelineState(stagingRoot, screenplay.document);
    }
    await renameWithRetry(stagingRoot, projectRoot);
  } catch (error) {
    if (await lstatOrNull(stagingRoot)) await rm(stagingRoot, { recursive: true, force: true });
    if (error?.code === 'EEXIST' || error?.code === 'ENOTEMPTY') {
      fail('PROJECT_EXISTS', `项目“${normalizedName}”已经存在`, error);
    }
    throw error;
  }
  return toPublicProject(metadata, projectRoot);
};
