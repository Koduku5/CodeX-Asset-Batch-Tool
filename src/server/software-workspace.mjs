import { randomUUID } from 'node:crypto';
import {
  lstat,
  mkdir,
  readdir,
  realpath,
  rm
} from 'node:fs/promises';
import { join } from 'node:path';

import {
  MAX_SCREENPLAY_BYTES,
  MAX_SCREENPLAY_FILES,
  MAX_TOTAL_SCREENPLAY_BYTES,
  PROJECT_ID_PATTERN,
  SOFTWARE_WORKSPACE_SCHEMA_VERSION,
  SoftwareWorkspaceError,
  fail,
  projectIdFromDisplayName,
  sanitizeScreenplayFilename,
  validateDisplayName,
  validateProjectId
} from './software-workspace/contracts.mjs';
import {
  assertPathInside,
  assertPlainExistingEntry,
  assertSafeTargetChain,
  lstatOrNull,
  samePath
} from './software-workspace/path-safety.mjs';
import {
  readProjectMetadata,
  toPublicProject,
  writeProjectMetadataAtomically
} from './software-workspace/project-metadata.mjs';
import {
  assertProjectEnvelope,
} from './software-workspace/project-envelope.mjs';
import {
  assertCurrentProjectLayoutV4,
  ensureCurrentProjectLayoutV4,
  inspectCurrentProjectLayoutV4
} from './project-storage/current-project-layout.mjs';
import { createProjectDeletion } from './software-workspace/project-deletion.mjs';
import { createProjectDirectory } from './software-workspace/project-creation.mjs';
import { assertNoPendingProjectDeletion, recoverProjectLifecycle } from './software-workspace/project-lifecycle-recovery.mjs';
import {
  buildTreeManifest,
  copySafeTree,
  makeLegacyPromptCatalogManifest,
  readTreeManifest,
  sameTreeManifest,
  validateSourceTree,
  writeTreeManifest
} from './software-workspace/shared-assets.mjs';
import {
  prepareScreenplayImport,
  recoverScreenplayImports,
  storeScreenplay
} from './software-workspace/screenplay-import.mjs';
import { screenplaySourceIsFrozen } from './screenplay-pipeline/state-store.mjs';
import { resolveSoftwareWorkspaceConfig } from './software-workspace/config.mjs';
import {
  materializeProjectRuntime,
  recoverDirectoryReplacement,
  replaceDirectory
} from './software-workspace/runtime-materialization.mjs';
import { renameWithRetry } from './software-workspace/rename-retry.mjs';
import { normalizeSeriesSettings, SeriesAssetLibrary } from './series-assets.mjs';
import { assertSeasonMembership, withSeasonMembership } from './multi-season-membership.mjs';
import { assertProjectSeriesMutable } from './series-project-mutability.mjs';
import { migrateSeasonProject } from './season-migration.mjs';

export {
  MAX_SCREENPLAY_BYTES,
  MAX_SCREENPLAY_FILES,
  MAX_TOTAL_SCREENPLAY_BYTES,
  PROJECT_ID_PATTERN,
  SOFTWARE_WORKSPACE_SCHEMA_VERSION,
  SoftwareWorkspaceError,
  projectIdFromDisplayName,
  sanitizeScreenplayFilename
};

export class SoftwareWorkspace {
  #initializePromise = null;
  #projectMutations = new Set();
  #projectMutationCompletions = new Map();
  #projectDeletion;
  #screenplayImports = new Set();

  constructor(options = {}) {
    Object.assign(this, resolveSoftwareWorkspaceConfig(options));
    this.#projectDeletion = createProjectDeletion(this, options);
  }

  async initialize() {
    if (this.#initializePromise === null) {
      this.#initializePromise = this.#initialize().catch((error) => {
        this.#initializePromise = null;
        throw error;
      });
    }
    return this.#initializePromise;
  }

  async #initialize() {
    await mkdir(this.softwareRoot, { recursive: true });
    await assertPlainExistingEntry(this.softwareRoot, 'softwareRoot', 'directory');
    await assertPlainExistingEntry(this.engineRoot, 'engineRoot', 'directory');
    const [realSoftwareRoot, realEngineRoot] = await Promise.all([
      realpath(this.softwareRoot),
      realpath(this.engineRoot)
    ]);
    if (samePath(realSoftwareRoot, realEngineRoot)) {
      fail('INVALID_ROOT', '软件数据目录不能与只读执行引擎目录指向同一位置');
    }
    await assertSafeTargetChain(this.softwareRoot, this.workspaceRoot, 'workspaceRoot');
    await mkdir(this.workspaceRoot, { recursive: true });
    await assertSafeTargetChain(this.softwareRoot, this.workspaceRoot, 'workspaceRoot');
    await assertSafeTargetChain(this.softwareRoot, this.projectsRoot, 'projectsRoot');
    await mkdir(this.projectsRoot, { recursive: true });
    await assertSafeTargetChain(this.softwareRoot, this.projectsRoot, 'projectsRoot');
    await recoverProjectLifecycle({
      softwareRoot: this.softwareRoot,
      projectsRoot: this.projectsRoot
    });
    const engineAssetsRoot = join(this.engineRoot, 'assets');
    const engineAssetsManifest = await buildTreeManifest(engineAssetsRoot, 'engineRoot/assets', {
      files: 0,
      bytes: 0,
      maxFiles: this.maxRuntimeFiles,
      maxBytes: this.maxRuntimeBytes
    });
    await recoverDirectoryReplacement(this, this.sharedAssetsRoot, 'sharedAssetsRoot');
    const sharedAssetsInfo = await lstatOrNull(this.sharedAssetsRoot);
    if (sharedAssetsInfo === null) {
      const stagingRoot = join(this.workspaceRoot, `.shared-assets-${randomUUID()}`);
      assertPathInside(this.softwareRoot, stagingRoot, 'shared-assets 临时目录');
      try {
        await copySafeTree(engineAssetsRoot, stagingRoot, 'engineRoot/assets', {
          files: 0,
          bytes: 0,
          maxFiles: this.maxRuntimeFiles,
          maxBytes: this.maxRuntimeBytes
        });
        const stagingManifest = await buildTreeManifest(stagingRoot, 'shared-assets 临时目录', {
          files: 0,
          bytes: 0,
          maxFiles: this.maxRuntimeFiles,
          maxBytes: this.maxRuntimeBytes
        });
        if (!sameTreeManifest(stagingManifest, engineAssetsManifest)) {
          fail('SOURCE_CHANGED_DURING_COPY', 'engineRoot/assets 在复制期间发生变化');
        }
        try {
          await renameWithRetry(stagingRoot, this.sharedAssetsRoot);
        } catch (error) {
          if ((error?.code === 'EEXIST' || error?.code === 'ENOTEMPTY') && await lstatOrNull(this.sharedAssetsRoot)) {
            // Another initializer completed the same first-run snapshot.
          } else {
            throw error;
          }
        }
      } finally {
        if (await lstatOrNull(stagingRoot)) await rm(stagingRoot, { recursive: true, force: true });
      }
    }
    await assertSafeTargetChain(this.softwareRoot, this.sharedAssetsRoot, 'sharedAssetsRoot');
    const sharedAssetsManifest = await buildTreeManifest(this.sharedAssetsRoot, 'sharedAssetsRoot', {
      files: 0,
      bytes: 0,
      maxFiles: this.maxRuntimeFiles,
      maxBytes: this.maxRuntimeBytes
    });
    const recordedManifest = await readTreeManifest(this.sharedAssetsManifestPath);
    if (sameTreeManifest(sharedAssetsManifest, engineAssetsManifest)) {
      if (!sameTreeManifest(recordedManifest, engineAssetsManifest)) {
        await writeTreeManifest(this.softwareRoot, this.sharedAssetsManifestPath, engineAssetsManifest);
      }
      return this.paths;
    }

    let safeSourceManifest = null;
    if (recordedManifest && sameTreeManifest(sharedAssetsManifest, recordedManifest)) {
      safeSourceManifest = recordedManifest;
    } else if (recordedManifest === null) {
      const legacyManifest = await makeLegacyPromptCatalogManifest(engineAssetsRoot, engineAssetsManifest);
      if (sameTreeManifest(sharedAssetsManifest, legacyManifest)) safeSourceManifest = legacyManifest;
    }
    if (safeSourceManifest) {
      const upgraded = await replaceDirectory(this, engineAssetsRoot, this.sharedAssetsRoot, 'sharedAssetsRoot', {
        expectedTargetManifest: safeSourceManifest,
        sourceManifest: engineAssetsManifest
      });
      if (upgraded) {
        await writeTreeManifest(this.softwareRoot, this.sharedAssetsManifestPath, engineAssetsManifest);
      }
    }
    return this.paths;
  }

  #projectRoot(projectId) {
    validateProjectId(projectId);
    const projectRoot = join(this.projectsRoot, projectId);
    assertPathInside(this.softwareRoot, projectRoot, `项目 ${projectId}`);
    return projectRoot;
  }

  async #canonicalProjectRoot(projectId, projectRoot) {
    await assertSafeTargetChain(this.softwareRoot, this.projectsRoot, 'projectsRoot');
    await assertSafeTargetChain(this.softwareRoot, projectRoot, `项目 ${projectId}`);
    const [canonicalSoftwareRoot, canonicalProjectsRoot, canonicalProjectRoot] = await Promise.all([
      realpath(this.softwareRoot),
      realpath(this.projectsRoot),
      realpath(projectRoot)
    ]);
    if (
      !samePath(canonicalProjectsRoot, join(canonicalSoftwareRoot, 'workspace', 'projects'))
      || !samePath(canonicalProjectRoot, join(canonicalProjectsRoot, projectId))
    ) {
      fail('PATH_OUTSIDE_SOFTWARE_ROOT', `项目 ${projectId} 未指向隔离项目目录`);
    }
    return { canonicalProjectsRoot, canonicalProjectRoot };
  }

  async #withProjectMutation(projectId, operation, { waitForActive = false } = {}) {
    while (this.#projectMutations.has(projectId)) {
      if (!waitForActive) {
        fail('PROJECT_MUTATION_BUSY', `项目 ${projectId} 正在执行其他项目操作`);
      }
      const completion = this.#projectMutationCompletions.get(projectId);
      if (!completion) {
        fail('PROJECT_MUTATION_BUSY', `项目 ${projectId} 的活动操作缺少完成信号`);
      }
      await completion;
    }
    let markCompleted;
    const completion = new Promise((resolve) => { markCompleted = resolve; });
    this.#projectMutations.add(projectId);
    this.#projectMutationCompletions.set(projectId, completion);
    try {
      return await operation();
    } finally {
      this.#projectMutations.delete(projectId);
      if (this.#projectMutationCompletions.get(projectId) === completion) {
        this.#projectMutationCompletions.delete(projectId);
      }
      markCompleted();
    }
  }

  async #scanProjectIds() {
    await this.initialize();
    const entries = await readdir(this.projectsRoot, { withFileTypes: true });
    const projectIds = [];
    for (const entry of entries) {
      const entryPath = join(this.projectsRoot, entry.name);
      const info = await lstat(entryPath);
      if (info.isSymbolicLink()) fail('UNSAFE_REPARSE_POINT', 'projects 目录中含有符号链接或目录联接');
      if (!PROJECT_ID_PATTERN.test(entry.name)) {
        if (entry.name.startsWith('.')) continue;
        fail('INVALID_PROJECT_DIRECTORY', `projects 目录中含有未知条目：${entry.name}`);
      }
      if (!entry.isDirectory() || !info.isDirectory()) fail('INVALID_PROJECT_DIRECTORY', `${entry.name} 不是项目目录`);
      await assertSafeTargetChain(this.softwareRoot, entryPath, `项目 ${entry.name}`);
      projectIds.push(entry.name);
    }
    return projectIds.sort((left, right) => left.localeCompare(right));
  }

  async listProjects() {
    const projectIds = await this.#scanProjectIds();
    const projects = [];
    for (const projectId of projectIds) {
      const projectRoot = this.#projectRoot(projectId);
      const layout = await inspectCurrentProjectLayoutV4(projectRoot);
      if (layout.state === 'current') projects.push(await this.getProject(projectId));
      else projects.push(Object.freeze({
        projectId,
        displayName: projectId,
        availability: layout.state === 'legacy' ? 'legacy-unsupported' : 'unavailable'
      }));
    }
    return projects;
  }

  async getProject(projectId) {
    const projectRoot = this.#projectRoot(projectId);
    await this.initialize();
    await assertSafeTargetChain(this.softwareRoot, projectRoot, `项目 ${projectId}`);
    await assertPlainExistingEntry(projectRoot, `项目 ${projectId}`, 'directory');
    await assertCurrentProjectLayoutV4(projectRoot);
    await assertProjectEnvelope(projectRoot);
    const { metadata } = await readProjectMetadata(projectRoot, projectId, this.maxDisplayNameLength);
    for (const directoryName of ['剧本', 'cache', '输出']) {
      await assertPlainExistingEntry(join(projectRoot, directoryName), `项目 ${projectId}/${directoryName}`, 'directory');
    }
    if (!this.#screenplayImports.has(projectId)) {
      await recoverScreenplayImports({
        softwareRoot: this.softwareRoot,
        projectId,
        screenplayRoot: join(projectRoot, '剧本')
      });
    }
    return toPublicProject(metadata, projectRoot);
  }
  async #createProject(displayName, screenplay = null, seriesAssets = undefined) {
    const normalizedName = validateDisplayName(displayName, this.maxDisplayNameLength);
    await this.initialize();
    const projectId = projectIdFromDisplayName(normalizedName);
    if (this.#projectMutations.has(projectId)) fail('PROJECT_MUTATION_BUSY', `项目 ${projectId} 正在执行其他项目操作`);
    const projectRoot = this.#projectRoot(projectId);
    const projectIds = await this.#scanProjectIds();
    await assertNoPendingProjectDeletion(this.projectsRoot, projectId);
    return createProjectDirectory(this, {
      normalizedName, projectId, projectRoot, projectIds, screenplay, seriesAssets
    });
  }

  async createProject(displayName, options = {}) {
    if (!options.seriesAssets) return this.#createProject(displayName);
    return withSeasonMembership(this, async () => {
      const seriesAssets = normalizeSeriesSettings(options.seriesAssets);
      await assertSeasonMembership(this, { projectId: projectIdFromDisplayName(displayName) }, seriesAssets, new SeriesAssetLibrary(this.workspaceRoot));
      return this.#createProject(displayName, null, seriesAssets);
    });
  }

  async createProjectFromScreenplay(displayName, screenplay) {
    return this.#createProject(displayName, screenplay);
  }

  async renameProject(projectId, displayName) {
    validateProjectId(projectId);
    const normalizedName = validateDisplayName(displayName, this.maxDisplayNameLength);
    return this.#withProjectMutation(projectId, async () => {
      await this.initialize();
      if (await lstatOrNull(this.#projectRoot(projectId)) === null) {
        fail('PROJECT_NOT_FOUND', `项目 ${projectId} 不存在`);
      }
      const project = await this.getProject(projectId);
      await this.#canonicalProjectRoot(projectId, project.projectRoot);
      const current = await readProjectMetadata(project.projectRoot, projectId, this.maxDisplayNameLength);
      if (current.metadata.displayName === normalizedName) return project;
      const document = { ...current.document, displayName: normalizedName };
      const metadata = { ...current.metadata, displayName: normalizedName };
      try {
        await writeProjectMetadataAtomically(this.softwareRoot, project.projectRoot, document);
      } catch (error) {
        if (error instanceof SoftwareWorkspaceError) throw error;
        fail('PROJECT_RENAME_FAILED', `项目 ${projectId} 重命名失败`, error);
      }
      return toPublicProject(metadata, project.projectRoot);
    });
  }

  async configureSeriesAssets(projectId, settings) {
    const seriesAssets = normalizeSeriesSettings(settings);
    return withSeasonMembership(this, () => this.#withProjectMutation(projectId, async () => {
      const project = await this.getProject(projectId);
      await assertProjectSeriesMutable(project);
      await assertSeasonMembership(this, project, seriesAssets, new SeriesAssetLibrary(this.workspaceRoot));
      if (seriesAssets.enabled && !project.seriesAssets?.enabled) {
        await migrateSeasonProject({ projectRoot: project.projectRoot, settings: seriesAssets,
          softwareScriptsRoot: join(this.engineRoot, 'scripts') });
      }
      const current = await readProjectMetadata(project.projectRoot, projectId, this.maxDisplayNameLength);
      await writeProjectMetadataAtomically(this.softwareRoot, project.projectRoot, { ...current.document, seriesAssets });
      return { ...project, seriesAssets };
    }));
  }

  async deleteProject(projectId) {
    validateProjectId(projectId);
    return this.#withProjectMutation(projectId, async () => {
      await this.initialize();
      if (await lstatOrNull(this.#projectRoot(projectId)) === null) {
        fail('PROJECT_NOT_FOUND', `项目 ${projectId} 不存在`);
      }
      const project = await this.getProject(projectId);
      const { canonicalProjectsRoot } = await this.#canonicalProjectRoot(projectId, project.projectRoot);
      await this.#projectDeletion.commit(projectId, project.projectRoot, canonicalProjectsRoot);
      return Object.freeze({ projectId, deleted: true });
    });
  }

  async materializeProjectRuntime(projectId) {
    validateProjectId(projectId);
    return this.#withProjectMutation(projectId, async () => {
      await this.initialize();
      const project = await this.getProject(projectId);
      return materializeProjectRuntime(this, project);
    }, { waitForActive: true });
  }

  async importScreenplay(projectId, { filename, buffer, stream, overwrite = false } = {}) {
    validateProjectId(projectId);
    const request = prepareScreenplayImport({ filename, buffer, stream, overwrite });
    return this.#withProjectMutation(projectId, async () => {
      await this.initialize();
      const project = await this.getProject(projectId);
      if (await screenplaySourceIsFrozen(project.projectRoot, projectId)) {
        fail(
          'SCREENPLAY_SOURCE_CHANGED',
          '正式运行已经冻结剧本来源；换稿必须新建项目'
        );
      }
      this.#screenplayImports.add(projectId);
      try {
        return await storeScreenplay({
          softwareRoot: this.softwareRoot,
          projectId,
          screenplayRoot: project.screenplayRoot,
          maxScreenplayBytes: this.maxScreenplayBytes,
          maxScreenplayFiles: this.maxScreenplayFiles,
          maxTotalScreenplayBytes: this.maxTotalScreenplayBytes,
          request
        });
      } finally {
        this.#screenplayImports.delete(projectId);
      }
    });
  }

  async startScreenplayRun(projectId, operation) {
    validateProjectId(projectId);
    if (typeof operation !== 'function') fail('INVALID_OPTION', '剧本运行操作必须是函数');
    return this.#withProjectMutation(projectId, async () => {
      await this.initialize();
      return operation(await this.getProject(projectId));
    });
  }
}
export const createSoftwareWorkspace = (options) => new SoftwareWorkspace(options);
