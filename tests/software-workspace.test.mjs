import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  lstat,
  mkdir,
  mkdtemp,
  open as openFile,
  readFile,
  realpath,
  readdir,
  rename as renamePath,
  rm,
  symlink,
  writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';

import {
  PROJECT_ID_PATTERN,
  createSoftwareWorkspace,
  projectIdFromDisplayName,
  sanitizeScreenplayFilename
} from '../src/server/software-workspace.mjs';
import {
  prepareScreenplayImport,
  recoverScreenplayImports,
  storeScreenplay,
  writeScreenplayImportJournalAtomic
} from '../src/server/software-workspace/screenplay-import.mjs';
import { materializeProjectRuntime as materializeProjectRuntimeDirect } from '../src/server/software-workspace/runtime-materialization.mjs';

const createFixture = async (t, options = {}) => {
  const root = await mkdtemp(join(tmpdir(), 'prompt-studio-workspace-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const packageRoot = join(root, 'package');
  const softwareRoot = join(root, 'software');
  await mkdir(join(packageRoot, 'assets', 'prompts'), { recursive: true });
  await mkdir(join(packageRoot, 'scripts', 'pipeline'), { recursive: true });
  await mkdir(join(packageRoot, 'references'), { recursive: true });
  await writeFile(join(packageRoot, 'assets', 'prompts', 'catalog.json'), '{"schemaVersion":1}\n');
  await writeFile(join(packageRoot, 'scripts', 'pipeline', 'asset_engine.py'), 'print("prepare")\n');
  await writeFile(join(packageRoot, 'SKILL.md'), '# Isolated project instructions\n');
  await writeFile(join(packageRoot, 'references', 'asset-rules.md'), '# Asset rules\n');
  const workspace = createSoftwareWorkspace({ softwareRoot, packageRoot, ...options });
  return { root, packageRoot, softwareRoot, workspace };
};

const treeDigest = async (root) => {
  const values = [];
  const visit = async (current, relativePath = '') => {
    const entries = await readdir(current, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const entryPath = join(current, entry.name);
      const childRelative = relativePath ? `${relativePath}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        values.push(`d:${childRelative}`);
        await visit(entryPath, childRelative);
      } else {
        const bytes = await readFile(entryPath);
        values.push(`f:${childRelative}:${createHash('sha256').update(bytes).digest('hex')}`);
      }
    }
  };
  await visit(root);
  return values;
};

const LEGACY_PROMPT_CATALOG = `{
  "version": 1,
  "paths": {
    "referenceModifiers": "modifiers/reference-mode.json",
    "apiDefaults": "fragments/api/default-templates.json"
  }
}
`;

const CURRENT_PROMPT_CATALOG = `{
  "version": 1,
  "paths": {
    "referenceModifiers": "modifiers/reference-mode.json",
    "conditionModules": "modifiers/condition-modules-v1.json",
    "apiDefaults": "fragments/api/default-templates.json"
  }
}
`;

const createLegacyPromptCatalogFixture = async (t) => {
  const fixture = await createFixture(t);
  const packagePromptRoot = join(fixture.packageRoot, 'assets', '图片生成', 'prompts');
  const sharedAssetsRoot = join(fixture.softwareRoot, 'workspace', 'shared-assets');
  const sharedPromptRoot = join(sharedAssetsRoot, '图片生成', 'prompts');
  await mkdir(join(packagePromptRoot, 'modifiers'), { recursive: true });
  await writeFile(join(packagePromptRoot, 'catalog.json'), CURRENT_PROMPT_CATALOG);
  await writeFile(join(packagePromptRoot, 'modifiers', 'condition-modules-v1.json'), '{"version":1,"modules":[]}\n');

  await mkdir(join(sharedAssetsRoot, 'prompts'), { recursive: true });
  await mkdir(join(sharedPromptRoot, 'modifiers'), { recursive: true });
  await writeFile(join(sharedAssetsRoot, 'prompts', 'catalog.json'), '{"schemaVersion":1}\n');
  await writeFile(join(sharedPromptRoot, 'catalog.json'), LEGACY_PROMPT_CATALOG);
  return { ...fixture, sharedAssetsRoot, sharedPromptRoot };
};

test('initialization and project creation write only below softwareRoot while package sources remain unchanged', async (t) => {
  const fixture = await createFixture(t, { clock: () => new Date('2026-08-04T00:00:00.000Z') });
  const packageBefore = await treeDigest(fixture.packageRoot);

  const paths = await fixture.workspace.initialize();
  assert.equal(paths.softwareRoot, fixture.softwareRoot);
  assert.equal(await readFile(join(paths.sharedAssetsRoot, 'prompts', 'catalog.json'), 'utf8'), '{"schemaVersion":1}\n');
  const sourceManifest = JSON.parse(await readFile(join(paths.workspaceRoot, '.shared-assets-source.json'), 'utf8'));
  assert.equal(sourceManifest.schemaVersion, 1);
  assert.equal(sourceManifest.algorithm, 'sha256-tree-v1');
  assert.match(sourceManifest.fingerprint, /^[a-f0-9]{64}$/u);

  const created = await fixture.workspace.createProject('高速公路测试');
  assert.match(created.projectId, PROJECT_ID_PATTERN);
  assert.equal(created.projectId, projectIdFromDisplayName('高速公路测试'));
  assert.equal(created.projectRoot.startsWith(fixture.softwareRoot), true);
  assert.deepEqual(JSON.parse(await readFile(join(created.projectRoot, '.ka', 'project.json'), 'utf8')), {
    schemaVersion: 1,
    projectId: created.projectId,
    displayName: '高速公路测试',
    createdAt: '2026-08-04T00:00:00.000Z'
  });
  for (const directoryName of ['剧本', 'cache', '输出']) {
    assert.equal((await lstat(join(created.projectRoot, directoryName))).isDirectory(), true);
  }
  assert.deepEqual(JSON.parse(await readFile(join(created.projectRoot, '.ka', 'layout.json'), 'utf8')), {
    version: 1,
    owner: 'ka-project-envelope'
  });
  assert.equal((await lstat(join(created.projectRoot, '.ka', 'state'))).isDirectory(), true);
  assert.equal(await lstat(join(created.projectRoot, 'project.json')).catch(() => null), null);
  assert.equal(await lstat(join(created.projectRoot, 'state')).catch(() => null), null);
  assert.deepEqual(await treeDigest(fixture.packageRoot), packageBefore);
  assert.deepEqual((await fixture.workspace.listProjects()).map(({ projectId }) => projectId), [created.projectId]);
});

test('initialization lists legacy projects as unsupported without migrating or deleting data', async (t) => {
  const fixture = await createFixture(t);
  const projectRoot = join(fixture.softwareRoot, 'workspace', 'projects', 'legacy-project');
  await Promise.all([
    mkdir(join(projectRoot, '剧本'), { recursive: true }),
    mkdir(join(projectRoot, 'cache', 'screenplay'), { recursive: true }),
    mkdir(join(projectRoot, '输出'), { recursive: true }),
    mkdir(join(projectRoot, 'state', 'gallery'), { recursive: true })
  ]);
  await writeFile(join(projectRoot, 'project.json'), `${JSON.stringify({
    schemaVersion: 1,
    projectId: 'legacy-project',
    displayName: '旧项目',
    createdAt: '2026-08-01T00:00:00.000Z'
  }, null, 2)}\n`, 'utf8');
  await writeFile(join(projectRoot, 'state', 'gallery', 'keep.json'), '{"keep":true}\n', 'utf8');

  await fixture.workspace.initialize();

  assert.deepEqual(await fixture.workspace.listProjects(), [{
    projectId: 'legacy-project',
    displayName: 'legacy-project',
    availability: 'legacy-unsupported'
  }]);
  await assert.rejects(
    fixture.workspace.getProject('legacy-project'),
    (error) => error?.code === 'LEGACY_PROJECT_UNSUPPORTED'
  );
  assert.equal(await readFile(join(projectRoot, 'state', 'gallery', 'keep.json'), 'utf8'), '{"keep":true}\n');
  assert.equal((await lstat(join(projectRoot, 'project.json'))).isFile(), true);
  assert.equal((await lstat(join(projectRoot, 'state'))).isDirectory(), true);
  assert.equal(await lstat(join(projectRoot, '.ka')).catch(() => null), null);
});

test('project rename atomically changes only displayName while preserving project identity and contents', async (t) => {
  const fixture = await createFixture(t, { clock: () => new Date('2026-08-04T00:00:00.000Z') });
  const created = await fixture.workspace.createProject('原项目名');
  await writeFile(join(created.cacheRoot, 'keep.json'), '{"keep":true}\n');
  const metadataPath = join(created.projectRoot, '.ka', 'project.json');
  const metadataBefore = {
    ...JSON.parse(await readFile(metadataPath, 'utf8')),
    extension: { keep: true }
  };
  await writeFile(metadataPath, `${JSON.stringify(metadataBefore, null, 2)}\n`);

  const renamed = await fixture.workspace.renameProject(created.projectId, '新项目名');

  assert.equal(renamed.projectId, created.projectId);
  assert.equal(renamed.projectRoot, created.projectRoot);
  assert.equal(renamed.displayName, '新项目名');
  assert.deepEqual(JSON.parse(await readFile(metadataPath, 'utf8')), {
    ...metadataBefore,
    displayName: '新项目名'
  });
  assert.equal(await readFile(join(created.cacheRoot, 'keep.json'), 'utf8'), '{"keep":true}\n');
  assert.deepEqual((await readdir(join(created.projectRoot, '.ka'))).filter((name) => name.startsWith('.project-')), []);
  assert.equal((await fixture.workspace.getProject(created.projectId)).displayName, '新项目名');
  await assert.rejects(fixture.workspace.renameProject(created.projectId, '../escape'), { code: 'INVALID_DISPLAY_NAME' });
});

test('project deletion removes exactly one isolated project and preserves siblings and shared assets', async (t) => {
  const fixture = await createFixture(t);
  const alpha = await fixture.workspace.createProject('删除目标');
  const beta = await fixture.workspace.createProject('保留目标');
  await writeFile(join(alpha.outputRoot, 'delete.txt'), 'delete me\n');
  await writeFile(join(beta.outputRoot, 'keep.txt'), 'keep project\n');
  await writeFile(join(fixture.workspace.paths.sharedAssetsRoot, 'keep-shared.txt'), 'keep shared\n');

  assert.deepEqual(await fixture.workspace.deleteProject(alpha.projectId), {
    projectId: alpha.projectId,
    deleted: true
  });

  assert.equal(await lstat(alpha.projectRoot).catch(() => null), null);
  assert.equal(await readFile(join(beta.outputRoot, 'keep.txt'), 'utf8'), 'keep project\n');
  assert.equal(
    await readFile(join(fixture.workspace.paths.sharedAssetsRoot, 'keep-shared.txt'), 'utf8'),
    'keep shared\n'
  );
  assert.deepEqual(
    (await readdir(fixture.workspace.paths.projectsRoot)).filter((name) => name.startsWith('.deleting-')),
    []
  );
  assert.deepEqual((await fixture.workspace.listProjects()).map(({ projectId }) => projectId), [beta.projectId]);
  await assert.rejects(fixture.workspace.deleteProject(alpha.projectId), { code: 'PROJECT_NOT_FOUND' });
  await assert.rejects(fixture.workspace.deleteProject('../escape'), { code: 'INVALID_PROJECT_ID' });
});

test('project deletion retries a transient rename failure before committing deletion', async (t) => {
  let renameAttempts = 0;
  const fixture = await createFixture(t, {
    renameProjectTreeImpl: async (source, target) => {
      renameAttempts += 1;
      if (renameAttempts < 3) {
        throw Object.assign(new Error('injected transient rename failure'), { code: 'EBUSY' });
      }
      await renamePath(source, target);
    }
  });
  const project = await fixture.workspace.createProject('删除改名重试测试');
  assert.deepEqual(await fixture.workspace.deleteProject(project.projectId), {
    projectId: project.projectId,
    deleted: true
  });
  assert.equal(renameAttempts, 3);
  assert.equal(await lstat(project.projectRoot).catch(() => null), null);
  assert.deepEqual(
    (await readdir(fixture.workspace.paths.projectsRoot)).filter((name) => name.startsWith('.deleting-')),
    []
  );
});

test('project deletion leaves the original project intact when rename retries are exhausted', async (t) => {
  let renameAttempts = 0;
  const fixture = await createFixture(t, {
    renameProjectTreeImpl: async () => {
      renameAttempts += 1;
      throw Object.assign(new Error('injected persistent rename failure'), { code: 'EACCES' });
    }
  });
  const project = await fixture.workspace.createProject('删除改名持续失败测试');
  const keepPath = join(project.cacheRoot, 'keep.json');
  await writeFile(keepPath, '{"keep":true}\n', 'utf8');
  await assert.rejects(
    fixture.workspace.deleteProject(project.projectId),
    (error) => error?.code === 'PROJECT_DELETE_FAILED' && error.cause?.code === 'EACCES'
  );
  assert.equal(renameAttempts, 4);
  assert.equal(await readFile(keepPath, 'utf8'), '{"keep":true}\n');
  assert.equal((await fixture.workspace.getProject(project.projectId)).projectId, project.projectId);
  assert.deepEqual(
    (await readdir(fixture.workspace.paths.projectsRoot)).filter((name) => name.startsWith('.deleting-')),
    []
  );
});

test('project deletion never restores a partially removed staged tree and startup finishes it', async (t) => {
  let stagedDeletionRoot = null;
  const fixture = await createFixture(t, {
    removeProjectTreeImpl: async (target) => {
      stagedDeletionRoot = target;
      await rm(join(target, 'cache'), { recursive: true, force: true });
      const error = new Error('injected removal interruption');
      error.code = 'EIO';
      throw error;
    }
  });
  const project = await fixture.workspace.createProject('删除提交点测试');
  await writeFile(join(project.cacheRoot, 'partial.txt'), 'remove before failure\n');
  await writeFile(join(project.outputRoot, 'remaining.txt'), 'remain staged\n');

  await assert.rejects(fixture.workspace.deleteProject(project.projectId), {
    code: 'PROJECT_DELETE_FAILED'
  });
  assert.equal(await lstat(project.projectRoot).catch(() => null), null);
  assert.equal((await lstat(stagedDeletionRoot)).isDirectory(), true);
  assert.equal(await lstat(join(stagedDeletionRoot, 'cache')).catch(() => null), null);
  assert.equal(await readFile(join(stagedDeletionRoot, '输出', 'remaining.txt'), 'utf8'), 'remain staged\n');
  await assert.rejects(fixture.workspace.createProject('删除提交点测试'), {
    code: 'PROJECT_DELETE_PENDING'
  });
  assert.equal((await lstat(stagedDeletionRoot)).isDirectory(), true);

  const restarted = createSoftwareWorkspace({
    softwareRoot: fixture.softwareRoot,
    packageRoot: fixture.packageRoot
  });
  await restarted.initialize();
  assert.equal(await lstat(stagedDeletionRoot).catch(() => null), null);
  assert.equal((await restarted.listProjects()).some(({ projectId }) => projectId === project.projectId), false);
});

test('project deletion rejects nested symbolic links without touching their external target', async (t) => {
  const fixture = await createFixture(t);
  const project = await fixture.workspace.createProject('链接删除测试');
  const external = join(fixture.root, 'external-delete-target');
  await mkdir(external);
  await writeFile(join(external, 'outside.txt'), 'outside\n');
  try {
    await symlink(external, join(project.cacheRoot, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    if (error?.code === 'EPERM' || error?.code === 'EACCES') {
      t.skip('当前系统不允许创建用于验证的符号链接或目录联接');
      return;
    }
    throw error;
  }

  await assert.rejects(fixture.workspace.deleteProject(project.projectId), { code: 'UNSAFE_REPARSE_POINT' });
  assert.equal((await lstat(project.projectRoot)).isDirectory(), true);
  assert.equal(await readFile(join(external, 'outside.txt'), 'utf8'), 'outside\n');
});

test('legacy unmodified shared assets receive the new conditionModules catalog source exactly once', async (t) => {
  const fixture = await createLegacyPromptCatalogFixture(t);
  const packageBefore = await treeDigest(fixture.packageRoot);

  await fixture.workspace.initialize();

  assert.equal(await readFile(join(fixture.sharedPromptRoot, 'catalog.json'), 'utf8'), CURRENT_PROMPT_CATALOG);
  assert.equal(
    await readFile(join(fixture.sharedPromptRoot, 'modifiers', 'condition-modules-v1.json'), 'utf8'),
    '{"version":1,"modules":[]}\n'
  );
  const manifest = JSON.parse(
    await readFile(join(fixture.softwareRoot, 'workspace', '.shared-assets-source.json'), 'utf8')
  );
  assert.equal(
    manifest.entries.some(({ path }) => path === '图片生成/prompts/modifiers/condition-modules-v1.json'),
    true
  );
  assert.deepEqual(await treeDigest(fixture.packageRoot), packageBefore);
});

test('legacy shared assets with any user change are preserved without recording false provenance', async (t) => {
  const fixture = await createLegacyPromptCatalogFixture(t);
  await writeFile(join(fixture.sharedAssetsRoot, 'user-custom.json'), '{"keep":true}\n');

  await fixture.workspace.initialize();

  assert.equal(await readFile(join(fixture.sharedPromptRoot, 'catalog.json'), 'utf8'), LEGACY_PROMPT_CATALOG);
  assert.equal(
    await lstat(join(fixture.sharedPromptRoot, 'modifiers', 'condition-modules-v1.json')).catch(() => null),
    null
  );
  assert.equal(await readFile(join(fixture.sharedAssetsRoot, 'user-custom.json'), 'utf8'), '{"keep":true}\n');
  assert.equal(
    await lstat(join(fixture.softwareRoot, 'workspace', '.shared-assets-source.json')).catch(() => null),
    null
  );
});

test('recorded source manifest permits a later untouched shared-assets snapshot to upgrade safely', async (t) => {
  const fixture = await createFixture(t);
  await fixture.workspace.initialize();
  const manifestPath = join(fixture.softwareRoot, 'workspace', '.shared-assets-source.json');
  const firstManifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  await writeFile(join(fixture.packageRoot, 'assets', 'prompts', 'catalog.json'), '{"schemaVersion":2}\n');
  await writeFile(join(fixture.packageRoot, 'assets', 'prompts', 'new-module.json'), '{"version":1}\n');

  const upgradedWorkspace = createSoftwareWorkspace({
    softwareRoot: fixture.softwareRoot,
    packageRoot: fixture.packageRoot
  });
  await upgradedWorkspace.initialize();

  assert.equal(
    await readFile(join(fixture.softwareRoot, 'workspace', 'shared-assets', 'prompts', 'catalog.json'), 'utf8'),
    '{"schemaVersion":2}\n'
  );
  assert.equal(
    await readFile(join(fixture.softwareRoot, 'workspace', 'shared-assets', 'prompts', 'new-module.json'), 'utf8'),
    '{"version":1}\n'
  );
  const upgradedManifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  assert.notEqual(upgradedManifest.fingerprint, firstManifest.fingerprint);
});

test('recorded source manifest never authorizes overwriting user-modified shared assets', async (t) => {
  const fixture = await createFixture(t);
  await fixture.workspace.initialize();
  const manifestPath = join(fixture.softwareRoot, 'workspace', '.shared-assets-source.json');
  const manifestBefore = await readFile(manifestPath, 'utf8');
  const sharedCatalogPath = join(fixture.softwareRoot, 'workspace', 'shared-assets', 'prompts', 'catalog.json');
  await writeFile(sharedCatalogPath, '{"user":"custom"}\n');
  await writeFile(join(fixture.packageRoot, 'assets', 'prompts', 'catalog.json'), '{"schemaVersion":2}\n');
  await writeFile(join(fixture.packageRoot, 'assets', 'prompts', 'new-module.json'), '{"version":1}\n');

  const upgradedWorkspace = createSoftwareWorkspace({
    softwareRoot: fixture.softwareRoot,
    packageRoot: fixture.packageRoot
  });
  await upgradedWorkspace.initialize();

  assert.equal(await readFile(sharedCatalogPath, 'utf8'), '{"user":"custom"}\n');
  assert.equal(
    await lstat(join(fixture.softwareRoot, 'workspace', 'shared-assets', 'prompts', 'new-module.json')).catch(() => null),
    null
  );
  assert.equal(await readFile(manifestPath, 'utf8'), manifestBefore);
});

test('customized shared assets gain the independent narrative prompt without replacing user content', async (t) => {
  const fixture = await createFixture(t);
  const paths = await fixture.workspace.initialize();
  const manifestPath = join(paths.workspaceRoot, '.shared-assets-source.json');
  const originalManifest = await readFile(manifestPath, 'utf8');
  const customPath = join(paths.sharedAssetsRoot, 'prompts', 'catalog.json');
  await writeFile(customPath, '{"user":"custom"}\n');
  const bundledRoot = join(fixture.packageRoot, 'assets', '剧本资产分析');
  await mkdir(bundledRoot, { recursive: true });
  await writeFile(join(bundledRoot, '剧情事件.md'), 'independent narrative prompt');
  const restart = () => createSoftwareWorkspace({
    softwareRoot: fixture.softwareRoot, packageRoot: fixture.packageRoot
  }).initialize();
  await restart();
  const target = join(paths.sharedAssetsRoot, '剧本资产分析', '剧情事件.md');
  assert.equal(await readFile(target, 'utf8'), 'independent narrative prompt');
  assert.equal(await readFile(customPath, 'utf8'), '{"user":"custom"}\n');
  assert.equal(await readFile(manifestPath, 'utf8'), originalManifest);
  await writeFile(target, 'user customized narrative');
  await restart();
  assert.equal(await readFile(target, 'utf8'), 'user customized narrative');
});

test('image customization does not freeze untouched screenplay rules, while edited Markdown survives upgrades', async t => {
  const fixture = await createFixture(t);
  const bundled = join(fixture.packageRoot, 'assets', '剧本资产分析', '候选提取');
  await mkdir(bundled, { recursive: true });
  await writeFile(join(bundled, 'characters.md'), 'character v1');
  await writeFile(join(bundled, 'scenes.md'), 'scene v1');
  const paths = await fixture.workspace.initialize();
  const shared = join(paths.sharedAssetsRoot, '剧本资产分析', '候选提取');
  const customImage = join(paths.sharedAssetsRoot, 'prompts', 'catalog.json');
  await writeFile(customImage, 'user image settings');
  const restart = () => createSoftwareWorkspace({ softwareRoot: fixture.softwareRoot,
    packageRoot: fixture.packageRoot }).initialize();
  await writeFile(join(bundled, 'characters.md'), 'character v2');
  await writeFile(join(bundled, 'scenes.md'), 'scene v2');
  await writeFile(join(bundled, '..', '剧情重要性.md'), 'new importance task');
  await restart();
  assert.equal(await readFile(join(shared, 'characters.md'), 'utf8'), 'character v2');
  assert.equal(await readFile(join(shared, '..', '剧情重要性.md'), 'utf8'), 'new importance task');
  await writeFile(join(shared, 'characters.md'), 'user character rule');
  await writeFile(join(bundled, 'characters.md'), 'character v3');
  await writeFile(join(bundled, 'scenes.md'), 'scene v3');
  await restart();
  assert.equal(await readFile(join(shared, 'characters.md'), 'utf8'), 'user character rule');
  assert.equal(await readFile(join(shared, 'scenes.md'), 'utf8'), 'scene v3');
  assert.equal(await readFile(customImage, 'utf8'), 'user image settings');
});

test('runtime materialization keeps one software script root and removes project copies', async (t) => {
  const fixture = await createFixture(t);
  await mkdir(join(fixture.packageRoot, 'scripts', 'pipeline', '__pycache__'));
  await writeFile(join(fixture.packageRoot, 'scripts', 'pipeline', '__pycache__', 'ignored.pyc'), 'generated cache');
  await writeFile(join(fixture.packageRoot, 'scripts', 'pipeline', 'ignored.pyc'), 'generated cache');
  const packageBefore = await treeDigest(fixture.packageRoot);
  const alpha = await fixture.workspace.createProject('项目 Alpha');
  const beta = await fixture.workspace.createProject('项目 Beta');
  await mkdir(join(alpha.projectRoot, 'scripts', 'pipeline'), { recursive: true });
  await writeFile(join(alpha.projectRoot, 'scripts', 'pipeline', 'legacy.py'), '# obsolete copy\n');
  const alphaRuntime = await fixture.workspace.materializeProjectRuntime(alpha.projectId);
  const betaRuntime = await fixture.workspace.materializeProjectRuntime(beta.projectId);

  assert.equal(alphaRuntime.scriptsRoot, betaRuntime.scriptsRoot);
  assert.equal(alphaRuntime.scriptsRoot, await realpath(join(fixture.packageRoot, 'scripts')));
  assert.equal(alphaRuntime.removedLegacyScripts, true);
  assert.equal(await lstat(join(alpha.projectRoot, 'scripts')).catch(() => null), null);
  assert.equal(await lstat(join(beta.projectRoot, 'scripts')).catch(() => null), null);

  const stableScriptPath = join(alphaRuntime.scriptsRoot, 'pipeline', 'asset_engine.py');
  const stableScriptBefore = await lstat(stableScriptPath);
  await new Promise((resolve) => setTimeout(resolve, 25));
  await fixture.workspace.materializeProjectRuntime(alpha.projectId);
  const stableScriptAfter = await lstat(stableScriptPath);
  assert.equal(stableScriptAfter.mtimeMs, stableScriptBefore.mtimeMs);

  assert.equal(await lstat(join(alpha.projectRoot, 'SKILL.md')).catch(() => null), null);
  assert.equal(await lstat(join(alpha.projectRoot, 'references')).catch(() => null), null);

  const alphaCatalog = join(alpha.projectRoot, 'assets', 'prompts', 'catalog.json');
  const betaCatalog = join(beta.projectRoot, 'assets', 'prompts', 'catalog.json');
  await writeFile(alphaCatalog, '{"project":"alpha"}\n');
  assert.equal(await readFile(betaCatalog, 'utf8'), '{"schemaVersion":1}\n');
  assert.equal(await readFile(stableScriptPath, 'utf8'), 'print("prepare")\n');

  await writeFile(join(fixture.workspace.paths.sharedAssetsRoot, 'prompts', 'catalog.json'), '{"shared":2}\n');
  await writeFile(join(alpha.cacheRoot, 'user-state.json'), '{"keep":true}\n');
  await writeFile(join(alpha.outputRoot, 'result.txt'), 'keep output\n');
  await writeFile(join(alpha.screenplayRoot, 'episode.txt'), 'keep screenplay\n');
  await fixture.workspace.materializeProjectRuntime(beta.projectId);
  await fixture.workspace.materializeProjectRuntime(alpha.projectId);
  assert.equal(await readFile(betaCatalog, 'utf8'), '{"shared":2}\n');
  assert.equal(await readFile(alphaCatalog, 'utf8'), '{"shared":2}\n');
  assert.equal(await readFile(join(alpha.cacheRoot, 'user-state.json'), 'utf8'), '{"keep":true}\n');
  assert.equal(await readFile(join(alpha.outputRoot, 'result.txt'), 'utf8'), 'keep output\n');
  assert.equal(await readFile(join(alpha.screenplayRoot, 'episode.txt'), 'utf8'), 'keep screenplay\n');
  assert.deepEqual(await treeDigest(fixture.packageRoot), packageBefore);
});

test('runtime materialization rejects a legacy marker before mutating project assets or scripts', async (t) => {
  const fixture = await createFixture(t);
  const project = await fixture.workspace.createProject('Legacy runtime gate');
  await mkdir(join(project.projectRoot, 'assets'), { recursive: true });
  await writeFile(join(project.projectRoot, 'assets', 'keep.txt'), 'keep assets\n', 'utf8');
  await mkdir(join(project.projectRoot, 'scripts'), { recursive: true });
  await writeFile(join(project.projectRoot, 'scripts', 'keep.py'), '# keep scripts\n', 'utf8');
  await writeFile(join(project.cacheRoot, '.layout.json'), `${JSON.stringify({
    version: 3,
    owner: 'ka-project-storage'
  })}\n`, 'utf8');
  const before = await treeDigest(project.projectRoot);

  await assert.rejects(
    materializeProjectRuntimeDirect(fixture.workspace, project),
    (error) => error?.code === 'LEGACY_PROJECT_UNSUPPORTED'
  );
  assert.deepEqual(await treeDigest(project.projectRoot), before);
});

test('startup restores a managed shared-assets backup before inspecting or upgrading it', async (t) => {
  const fixture = await createFixture(t);
  const paths = await fixture.workspace.initialize();
  const customState = join(paths.sharedAssetsRoot, 'user-formal-state.json');
  await writeFile(customState, '{"keep":true}\n', 'utf8');

  const backupRoot = `${paths.sharedAssetsRoot}.backup-11111111-1111-4111-8111-111111111111`;
  const stageRoot = `${paths.sharedAssetsRoot}.stage-22222222-2222-4222-8222-222222222222`;
  await renamePath(paths.sharedAssetsRoot, backupRoot);
  await mkdir(stageRoot, { recursive: true });
  await writeFile(join(stageRoot, 'partial.json'), '{}\n', 'utf8');

  const restarted = createSoftwareWorkspace({
    softwareRoot: fixture.softwareRoot,
    packageRoot: fixture.packageRoot
  });
  await restarted.initialize();

  assert.equal(await readFile(customState, 'utf8'), '{"keep":true}\n');
  assert.equal(await lstat(backupRoot).catch(() => null), null);
  assert.equal(await lstat(stageRoot).catch(() => null), null);
});

test('runtime materialization removes recovered legacy project-script replacement directories', async (t) => {
  const fixture = await createFixture(t);
  const project = await fixture.workspace.createProject('Runtime recovery');
  const runtime = await fixture.workspace.materializeProjectRuntime(project.projectId);
  const legacyScriptsRoot = join(project.projectRoot, 'scripts');
  const backupRoot = `${legacyScriptsRoot}.backup-33333333-3333-4333-8333-333333333333`;
  const stageRoot = `${legacyScriptsRoot}.stage-44444444-4444-4444-8444-444444444444`;
  await mkdir(join(backupRoot, 'pipeline'), { recursive: true });
  await writeFile(join(backupRoot, 'pipeline', 'legacy.py'), '# old generated copy\n');
  await mkdir(stageRoot, { recursive: true });
  await writeFile(join(stageRoot, 'partial.txt'), 'partial\n', 'utf8');
  await writeFile(
    join(fixture.packageRoot, 'scripts', 'pipeline', 'asset_engine.py'),
    'print("prepare-v2")\n',
    'utf8'
  );

  await fixture.workspace.materializeProjectRuntime(project.projectId);

  assert.equal(
    await readFile(join(runtime.scriptsRoot, 'pipeline', 'asset_engine.py'), 'utf8'),
    'print("prepare-v2")\n'
  );
  assert.equal(await lstat(legacyScriptsRoot).catch(() => null), null);
  assert.equal(await lstat(backupRoot).catch(() => null), null);
  assert.equal(await lstat(stageRoot).catch(() => null), null);
});

test('startup discards an uncommitted create and finishes an interrupted project deletion', async (t) => {
  const fixture = await createFixture(t);
  const project = await fixture.workspace.createProject('Lifecycle recovery');
  const keepPath = join(project.cacheRoot, 'keep.json');
  await writeFile(keepPath, '{"keep":true}\n', 'utf8');
  const deletingRoot = join(
    fixture.workspace.paths.projectsRoot,
    `.deleting-${project.projectId}-55555555-5555-4555-8555-555555555555`
  );
  const creatingRoot = join(
    fixture.workspace.paths.projectsRoot,
    '.creating-orphan-project-66666666-6666-4666-8666-666666666666'
  );
  await renamePath(project.projectRoot, deletingRoot);
  await mkdir(creatingRoot, { recursive: true });
  await writeFile(join(creatingRoot, 'partial.json'), '{}\n', 'utf8');

  const restarted = createSoftwareWorkspace({
    softwareRoot: fixture.softwareRoot,
    packageRoot: fixture.packageRoot
  });
  await restarted.initialize();

  assert.equal(await lstat(keepPath).catch(() => null), null);
  assert.equal(await lstat(deletingRoot).catch(() => null), null);
  assert.equal(await lstat(creatingRoot).catch(() => null), null);
  assert.equal((await restarted.listProjects()).some(({ projectId }) => projectId === project.projectId), false);
});

test('project names, project limits, and project ids reject dangerous or ambiguous input', async (t) => {
  const fixture = await createFixture(t, { maxProjects: 1, maxDisplayNameLength: 12 });
  for (const displayName of ['', ' name', 'name ', '..', '../escape', 'bad/name', 'bad\\name', 'line\nbreak', '1234567890123']) {
    await assert.rejects(fixture.workspace.createProject(displayName), { code: 'INVALID_DISPLAY_NAME' });
  }
  await fixture.workspace.createProject('项目一');
  await assert.rejects(fixture.workspace.createProject('项目二'), { code: 'PROJECT_LIMIT_REACHED' });
  await assert.rejects(fixture.workspace.getProject('../escape'), { code: 'INVALID_PROJECT_ID' });
  await assert.rejects(fixture.workspace.materializeProjectRuntime('..'), { code: 'INVALID_PROJECT_ID' });
  assert.throws(
    () => createSoftwareWorkspace({ softwareRoot: fixture.packageRoot, packageRoot: fixture.packageRoot }),
    { code: 'INVALID_ROOT' }
  );
});

test('symbolic links and directory junctions are rejected in source and project target trees', async (t) => {
  const fixture = await createFixture(t);
  const external = join(fixture.root, 'external');
  await mkdir(external);
  await writeFile(join(external, 'outside.txt'), 'outside');
  const sourceLink = join(fixture.packageRoot, 'assets', 'linked');
  try {
    await symlink(external, sourceLink, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    if (error?.code === 'EPERM' || error?.code === 'EACCES') {
      t.skip('当前系统不允许创建用于验证的符号链接或目录联接');
      return;
    }
    throw error;
  }
  await assert.rejects(fixture.workspace.initialize(), { code: 'UNSAFE_REPARSE_POINT' });

  await rm(sourceLink, { force: true });
  const linkedProjectsRoot = join(fixture.softwareRoot, 'workspace', 'projects');
  const externalRecovery = join(external, '.creating-orphan-project-66666666-6666-4666-8666-666666666666');
  await mkdir(externalRecovery);
  await mkdir(dirname(linkedProjectsRoot), { recursive: true });
  await rm(linkedProjectsRoot, { recursive: true, force: true });
  await symlink(external, linkedProjectsRoot, process.platform === 'win32' ? 'junction' : 'dir');
  const linkedWorkspace = createSoftwareWorkspace({ softwareRoot: fixture.softwareRoot, packageRoot: fixture.packageRoot });
  await assert.rejects(linkedWorkspace.initialize(), { code: 'UNSAFE_REPARSE_POINT' });
  assert.equal((await lstat(externalRecovery)).isDirectory(), true);
  await rm(linkedProjectsRoot, { force: true });

  const safeWorkspace = createSoftwareWorkspace({ softwareRoot: fixture.softwareRoot, packageRoot: fixture.packageRoot });
  const project = await safeWorkspace.createProject('安全项目');
  await rm(project.screenplayRoot, { recursive: true, force: true });
  await symlink(external, project.screenplayRoot, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(
    safeWorkspace.importScreenplay(project.projectId, { filename: 'episode.txt', buffer: Buffer.from('data') }),
    { code: 'UNSAFE_REPARSE_POINT' }
  );
  assert.equal(await readFile(join(external, 'outside.txt'), 'utf8'), 'outside');
});

test('screenplays support buffer and stream imports, sanitize names, and require explicit overwrite', async (t) => {
  const fixture = await createFixture(t);
  const project = await fixture.workspace.createProject('导入测试');

  assert.equal(sanitizeScreenplayFilename(' 第 1 集:草稿.TXT '), '第 1 集_草稿.txt');
  assert.equal(sanitizeScreenplayFilename(' 雾港:盲测.MD '), '雾港_盲测.md');
  const first = await fixture.workspace.importScreenplay(project.projectId, {
    filename: ' 第 1 集:草稿.TXT ',
    buffer: Buffer.from('first')
  });
  assert.equal(first.filename, '第 1 集_草稿.txt');
  assert.equal(first.size, 5);
  assert.equal(await readFile(first.path, 'utf8'), 'first');
  await assert.rejects(
    fixture.workspace.importScreenplay(project.projectId, { filename: first.filename, buffer: Buffer.from('second') }),
    { code: 'SCREENPLAY_EXISTS' }
  );
  await fixture.workspace.importScreenplay(project.projectId, {
    filename: first.filename,
    stream: Readable.from([Buffer.from('sec'), Buffer.from('ond')]),
    overwrite: true
  });
  assert.equal(await readFile(first.path, 'utf8'), 'second');
  assert.deepEqual((await readdir(project.screenplayRoot)).filter((name) => name.startsWith('.upload-')), []);
});

test('screenplay imports are serialized with other mutations of the same project', async (t) => {
  const fixture = await createFixture(t);
  const project = await fixture.workspace.createProject('并发导入测试');
  let markStreamStarted;
  const streamStarted = new Promise((resolve) => { markStreamStarted = resolve; });
  let releaseStream;
  const streamReleased = new Promise((resolve) => { releaseStream = resolve; });
  const blockingStream = {
    async *[Symbol.asyncIterator]() {
      markStreamStarted();
      await streamReleased;
      yield Buffer.from('first upload');
    }
  };
  const firstImport = fixture.workspace.importScreenplay(project.projectId, {
    filename: 'first.txt',
    stream: blockingStream
  });
  await streamStarted;
  try {
    await assert.rejects(
      fixture.workspace.importScreenplay(project.projectId, {
        filename: 'second.txt',
        buffer: Buffer.from('second upload')
      }),
      { code: 'PROJECT_MUTATION_BUSY' }
    );
  } finally {
    releaseStream();
  }
  await firstImport;
  assert.equal(await readFile(join(project.screenplayRoot, 'first.txt'), 'utf8'), 'first upload');
  assert.equal(await lstat(join(project.screenplayRoot, 'second.txt')).catch(() => null), null);
});

test('runtime materialization waits for an active project mutation instead of failing recovery', async (t) => {
  const fixture = await createFixture(t);
  const project = await fixture.workspace.createProject('运行时恢复并发测试');
  let markMutationStarted;
  const mutationStarted = new Promise((resolve) => { markMutationStarted = resolve; });
  let releaseMutation;
  const mutationReleased = new Promise((resolve) => { releaseMutation = resolve; });
  const activeMutation = fixture.workspace.startScreenplayRun(project.projectId, async () => {
    markMutationStarted();
    await mutationReleased;
  });
  await mutationStarted;

  let materializationSettled = false;
  const materialization = fixture.workspace.materializeProjectRuntime(project.projectId).then(
    (value) => {
      materializationSettled = true;
      return { value, error: null };
    },
    (error) => {
      materializationSettled = true;
      return { value: null, error };
    }
  );
  await new Promise((resolve) => setImmediate(resolve));

  try {
    assert.equal(materializationSettled, false);
  } finally {
    releaseMutation();
  }
  await activeMutation;
  const result = await materialization;
  assert.equal(result.error, null);
  assert.equal(result.value.projectId, project.projectId);
});

test('screenplay overwrite restores the original file when installing the replacement fails', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'prompt-studio-screenplay-rollback-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const softwareRoot = join(root, 'software');
  const screenplayRoot = join(softwareRoot, 'workspace', 'projects', 'project-a', '剧本');
  await mkdir(screenplayRoot, { recursive: true });
  const finalPath = join(screenplayRoot, 'episode.txt');
  await writeFile(finalPath, 'original', 'utf8');
  let renameCount = 0;

  await assert.rejects(
    storeScreenplay({
      softwareRoot,
      projectId: 'project-a',
      screenplayRoot,
      maxScreenplayBytes: 1024,
      request: prepareScreenplayImport({
        filename: 'episode.txt',
        buffer: Buffer.from('replacement'),
        overwrite: true
      }),
      renameFile: async (source, target) => {
        renameCount += 1;
        if (renameCount === 2) throw Object.assign(new Error('injected install failure'), { code: 'EACCES' });
        return renamePath(source, target);
      }
    }),
    { code: 'EACCES' }
  );

  assert.equal(await readFile(finalPath, 'utf8'), 'original');
  assert.deepEqual((await readdir(screenplayRoot)).filter((name) => name.startsWith('.upload-')), []);
});

test('screenplay overwrite retains the only backup when installation and restoration both fail', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'prompt-studio-screenplay-recovery-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const softwareRoot = join(root, 'software');
  const screenplayRoot = join(softwareRoot, 'workspace', 'projects', 'project-a', '剧本');
  await mkdir(screenplayRoot, { recursive: true });
  const finalPath = join(screenplayRoot, 'episode.txt');
  await writeFile(finalPath, 'original', 'utf8');
  let renameCount = 0;

  await assert.rejects(
    storeScreenplay({
      softwareRoot,
      projectId: 'project-a',
      screenplayRoot,
      maxScreenplayBytes: 1024,
      request: prepareScreenplayImport({
        filename: 'episode.txt',
        buffer: Buffer.from('replacement'),
        overwrite: true
      }),
      renameFile: async (source, target) => {
        renameCount += 1;
        if (renameCount === 2) throw Object.assign(new Error('injected install failure'), { code: 'EACCES' });
        if (renameCount === 3) throw Object.assign(new Error('injected restore failure'), { code: 'EBUSY' });
        return renamePath(source, target);
      }
    }),
    (error) => error?.code === 'SCREENPLAY_RECOVERY_REQUIRED'
      && error.cause instanceof AggregateError
  );

  assert.equal(await lstat(finalPath).catch(() => null), null);
  const entries = await readdir(screenplayRoot);
  const backups = entries.filter((name) => name.startsWith('.upload-backup-'));
  const journals = entries.filter((name) => name.startsWith('.upload-journal-') && name.endsWith('.json'));
  const temporaryUploads = entries.filter((name) => name.startsWith('.upload-')
    && !name.startsWith('.upload-backup-')
    && !name.startsWith('.upload-journal-'));
  assert.equal(backups.length, 1);
  assert.equal(journals.length, 1);
  assert.equal(await readFile(join(screenplayRoot, backups[0]), 'utf8'), 'original');
  assert.deepEqual(temporaryUploads, []);

  assert.deepEqual(await recoverScreenplayImports({
    softwareRoot,
    projectId: 'project-a',
    screenplayRoot
  }), [{ filename: 'episode.txt', outcome: 'restored' }]);
  assert.equal(await readFile(finalPath, 'utf8'), 'original');
  assert.deepEqual(
    (await readdir(screenplayRoot)).filter((name) => name.startsWith('.upload-')),
    []
  );
});

test('screenplay overwrite journal is file-synced and atomically installed before the original moves', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'prompt-studio-screenplay-journal-sync-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const softwareRoot = join(root, 'software');
  const screenplayRoot = join(softwareRoot, 'workspace', 'projects', 'project-a', '剧本');
  await mkdir(screenplayRoot, { recursive: true });
  const finalPath = join(screenplayRoot, 'episode.txt');
  await writeFile(finalPath, 'original', 'utf8');
  const events = [];
  const journalWriter = (directory, journalPath, value) => writeScreenplayImportJournalAtomic(
    directory,
    journalPath,
    value,
    {
      openFile: async (...args) => {
        const handle = await openFile(...args);
        return {
          writeFile: async (...writeArgs) => {
            events.push('journal-write');
            return handle.writeFile(...writeArgs);
          },
          sync: async () => {
            events.push('journal-file-sync');
            return handle.sync();
          },
          close: async () => {
            events.push('journal-close');
            return handle.close();
          }
        };
      },
      renameFile: async (source, target) => {
        assert.equal(dirname(source), screenplayRoot);
        assert.equal(dirname(target), screenplayRoot);
        events.push('journal-rename');
        await renamePath(source, target);
      },
      syncDirectory: async () => { events.push('journal-directory-sync'); }
    }
  );
  await storeScreenplay({
    softwareRoot,
    projectId: 'project-a',
    screenplayRoot,
    maxScreenplayBytes: 1024,
    request: prepareScreenplayImport({
      filename: 'episode.txt',
      buffer: Buffer.from('replacement'),
      overwrite: true
    }),
    journalWriter,
    renameFile: async (source, target) => {
      if (source === finalPath) {
        assert.deepEqual(events.slice(0, 5), [
          'journal-write',
          'journal-file-sync',
          'journal-close',
          'journal-rename',
          'journal-directory-sync'
        ]);
      }
      await renamePath(source, target);
    },
    syncDirectory: async () => {}
  });
  assert.equal(await readFile(finalPath, 'utf8'), 'replacement');
});

test('screenplay overwrite keeps the original and removes stages when journal fsync fails', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'prompt-studio-screenplay-journal-fault-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const softwareRoot = join(root, 'software');
  const screenplayRoot = join(softwareRoot, 'workspace', 'projects', 'project-a', '剧本');
  await mkdir(screenplayRoot, { recursive: true });
  const finalPath = join(screenplayRoot, 'episode.txt');
  await writeFile(finalPath, 'original', 'utf8');

  await assert.rejects(storeScreenplay({
    softwareRoot,
    projectId: 'project-a',
    screenplayRoot,
    maxScreenplayBytes: 1024,
    request: prepareScreenplayImport({
      filename: 'episode.txt',
      buffer: Buffer.from('replacement'),
      overwrite: true
    }),
    journalWriter: (directory, journalPath, value) => writeScreenplayImportJournalAtomic(
      directory,
      journalPath,
      value,
      {
        openFile: async (...args) => {
          const handle = await openFile(...args);
          return {
            writeFile: (...writeArgs) => handle.writeFile(...writeArgs),
            sync: async () => { throw Object.assign(new Error('injected fsync failure'), { code: 'EIO' }); },
            close: () => handle.close()
          };
        }
      }
    )
  }), { code: 'EIO' });
  assert.equal(await readFile(finalPath, 'utf8'), 'original');
  assert.deepEqual((await readdir(screenplayRoot)).filter((name) => name.startsWith('.upload-')), []);
});

test('screenplay initialization fails closed and preserves orphan backup and upload files', async (t) => {
  const fixture = await createFixture(t);
  const project = await fixture.workspace.createProject('孤立导入恢复');
  const backupName = '.upload-backup-11111111-1111-4111-8111-111111111111.tmp';
  const tempName = '.upload-22222222-2222-4222-8222-222222222222.tmp';
  await writeFile(join(project.screenplayRoot, backupName), 'only original copy', 'utf8');
  await writeFile(join(project.screenplayRoot, tempName), 'incoming bytes', 'utf8');

  await assert.rejects(fixture.workspace.getProject(project.projectId), {
    code: 'SCREENPLAY_RECOVERY_REQUIRED'
  });
  assert.equal(await readFile(join(project.screenplayRoot, backupName), 'utf8'), 'only original copy');
  assert.equal(await readFile(join(project.screenplayRoot, tempName), 'utf8'), 'incoming bytes');
});

test('screenplay initialization discards orphan upload and journal-stage files when no backup exists', async (t) => {
  const fixture = await createFixture(t);
  const project = await fixture.workspace.createProject('可清理导入恢复');
  const tempName = '.upload-22222222-2222-4222-8222-222222222222.tmp';
  const stageName = '.upload-journal-stage-33333333-3333-4333-8333-333333333333.tmp';
  await writeFile(join(project.screenplayRoot, tempName), 'uncommitted incoming bytes', 'utf8');
  await writeFile(join(project.screenplayRoot, stageName), '{incomplete', 'utf8');

  await fixture.workspace.getProject(project.projectId);

  assert.equal(await lstat(join(project.screenplayRoot, tempName)).catch(() => null), null);
  assert.equal(await lstat(join(project.screenplayRoot, stageName)).catch(() => null), null);
});

test('screenplay recovery fails closed without mutating artifacts when its journal is corrupt', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'prompt-studio-screenplay-corrupt-journal-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const softwareRoot = join(root, 'software');
  const screenplayRoot = join(softwareRoot, 'workspace', 'projects', 'project-a', '剧本');
  await mkdir(screenplayRoot, { recursive: true });
  const journalName = '.upload-journal-33333333-3333-4333-8333-333333333333.json';
  const backupName = '.upload-backup-44444444-4444-4444-8444-444444444444.tmp';
  const tempName = '.upload-55555555-5555-4555-8555-555555555555.tmp';
  await writeFile(join(screenplayRoot, journalName), '{broken', 'utf8');
  await writeFile(join(screenplayRoot, backupName), 'original', 'utf8');
  await writeFile(join(screenplayRoot, tempName), 'replacement', 'utf8');

  await assert.rejects(recoverScreenplayImports({
    softwareRoot,
    projectId: 'project-a',
    screenplayRoot
  }), { code: 'SCREENPLAY_RECOVERY_REQUIRED' });
  assert.equal(await readFile(join(screenplayRoot, journalName), 'utf8'), '{broken');
  assert.equal(await readFile(join(screenplayRoot, backupName), 'utf8'), 'original');
  assert.equal(await readFile(join(screenplayRoot, tempName), 'utf8'), 'replacement');
});

test('screenplay recovery preserves every artifact when journals target the same final file', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'prompt-studio-screenplay-duplicate-final-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const softwareRoot = join(root, 'software');
  const screenplayRoot = join(softwareRoot, 'workspace', 'projects', 'project-a', '剧本');
  await mkdir(screenplayRoot, { recursive: true });
  const records = [
    {
      journalName: '.upload-journal-11111111-1111-4111-8111-111111111111.json',
      tempName: '.upload-22222222-2222-4222-8222-222222222222.tmp',
      backupName: '.upload-backup-33333333-3333-4333-8333-333333333333.tmp',
      incomingSha256: 'a'.repeat(64)
    },
    {
      journalName: '.upload-journal-44444444-4444-4444-8444-444444444444.json',
      tempName: '.upload-55555555-5555-4555-8555-555555555555.tmp',
      backupName: '.upload-backup-66666666-6666-4666-8666-666666666666.tmp',
      incomingSha256: 'b'.repeat(64)
    }
  ];
  for (const [index, record] of records.entries()) {
    const journal = {
      version: 1,
      projectId: 'project-a',
      finalName: 'episode.txt',
      tempName: record.tempName,
      backupName: record.backupName,
      incomingSize: 11 + index,
      incomingSha256: record.incomingSha256
    };
    await writeFile(join(screenplayRoot, record.journalName), `${JSON.stringify(journal, null, 2)}\n`, 'utf8');
    await writeFile(join(screenplayRoot, record.tempName), `incoming-${index}`, 'utf8');
    await writeFile(join(screenplayRoot, record.backupName), `original-${index}`, 'utf8');
  }
  const before = (await readdir(screenplayRoot)).sort();

  await assert.rejects(recoverScreenplayImports({
    softwareRoot,
    projectId: 'project-a',
    screenplayRoot
  }), { code: 'SCREENPLAY_RECOVERY_REQUIRED' });

  assert.deepEqual((await readdir(screenplayRoot)).sort(), before);
  for (const [index, record] of records.entries()) {
    assert.equal(await readFile(join(screenplayRoot, record.tempName), 'utf8'), `incoming-${index}`);
    assert.equal(await readFile(join(screenplayRoot, record.backupName), 'utf8'), `original-${index}`);
  }
});

test('screenplay import rejects paths, unsupported types, invalid payloads, and oversized streams without residue', async (t) => {
  const fixture = await createFixture(t, { maxScreenplayBytes: 8 });
  const project = await fixture.workspace.createProject('限制测试');
  await assert.rejects(
    fixture.workspace.importScreenplay(project.projectId, { filename: '../escape.txt', buffer: Buffer.from('x') }),
    { code: 'UNSAFE_FILENAME' }
  );
  await assert.rejects(
    fixture.workspace.importScreenplay(project.projectId, { filename: 'image.png', buffer: Buffer.from('x') }),
    { code: 'UNSUPPORTED_SCREENPLAY_TYPE' }
  );
  await assert.rejects(
    fixture.workspace.importScreenplay(project.projectId, { filename: 'episode.txt', buffer: 'not bytes' }),
    { code: 'INVALID_UPLOAD_BODY' }
  );
  await assert.rejects(
    fixture.workspace.importScreenplay(project.projectId, { filename: 'empty.txt', buffer: Buffer.alloc(0) }),
    { code: 'EMPTY_SCREENPLAY' }
  );
  await assert.rejects(
    fixture.workspace.importScreenplay(project.projectId, {
      filename: 'episode.docx',
      stream: Readable.from([Buffer.alloc(4), Buffer.alloc(5)])
    }),
    { code: 'SCREENPLAY_TOO_LARGE' }
  );
  assert.deepEqual(await readdir(project.screenplayRoot), []);
  assert.equal(await lstat(join(fixture.root, 'escape.txt')).catch(() => null), null);
});

test('screenplay import enforces pipeline file-count and aggregate-byte limits before commit', async (t) => {
  const fixture = await createFixture(t, {
    maxScreenplayBytes: 16,
    maxScreenplayFiles: 2,
    maxTotalScreenplayBytes: 10
  });
  const project = await fixture.workspace.createProject('来源总量限制');
  await fixture.workspace.importScreenplay(project.projectId, {
    filename: 'first.txt',
    buffer: Buffer.from('1234')
  });
  await fixture.workspace.importScreenplay(project.projectId, {
    filename: 'second.docx',
    buffer: Buffer.from('5678')
  });
  await assert.rejects(
    fixture.workspace.importScreenplay(project.projectId, {
      filename: 'third.txt',
      buffer: Buffer.from('x')
    }),
    { code: 'TOO_MANY_SCREENPLAYS' }
  );
  await assert.rejects(
    fixture.workspace.importScreenplay(project.projectId, {
      filename: 'second.docx',
      buffer: Buffer.from('1234567'),
      overwrite: true
    }),
    { code: 'SCREENPLAY_COLLECTION_TOO_LARGE' }
  );
  assert.equal(await readFile(join(project.screenplayRoot, 'second.docx'), 'utf8'), '5678');
  assert.deepEqual(
    (await readdir(project.screenplayRoot)).filter((name) => name.startsWith('.upload-')),
    []
  );
});
