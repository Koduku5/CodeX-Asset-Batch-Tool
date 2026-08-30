import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  currentScreenplayStoragePaths,
  projectOwnerPath
} from '../engine/scripts/lib/project-storage-layout.mjs';
import { createScreenplayPipelineSupervisor } from '../src/server/screenplay-pipeline-supervisor.mjs';
import { createSoftwareWorkspace } from '../src/server/software-workspace.mjs';

const createFixture = async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-screenplay-pipeline-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const engineRoot = join(root, 'engine');
  const softwareRoot = join(root, 'software');
  await mkdir(join(engineRoot, 'assets'), { recursive: true });
  await writeFile(join(engineRoot, 'assets', 'catalog.json'), '{}\n', 'utf8');
  const workspace = createSoftwareWorkspace({ softwareRoot, engineRoot });
  const supervisor = createScreenplayPipelineSupervisor({
    workspace,
    clock: () => new Date('2026-08-30T01:02:03.000Z')
  });
  return { root, softwareRoot, workspace, supervisor };
};

const treeContents = async (root) => {
  const values = [];
  const visit = async (directory, prefix = '') => {
    for (const entry of (await readdir(directory, { withFileTypes: true }))
      .sort((left, right) => left.name.localeCompare(right.name))) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        values.push(`d:${relative}`);
        await visit(join(directory, entry.name), relative);
      } else {
        values.push(`f:${relative}:${await readFile(join(directory, entry.name), 'utf8')}`);
      }
    }
  };
  await visit(root);
  return values;
};

test('TXT screenplay creates a layout v4 project with traceable episode and scene spans', async (context) => {
  const fixture = await createFixture(context);
  const screenplay = [
    '第10集 雾港',
    '第8场 仓库',
    '林舟推门而入。',
    '第3集 回潮',
    '第2场 码头',
    '潮水漫过台阶。'
  ].join('\r\n');

  const created = await fixture.supervisor.createProject({
    displayName: '雾港追踪',
    screenplay: { filename: '雾港.txt', buffer: Buffer.from(screenplay, 'utf8') }
  });
  const restarted = createScreenplayPipelineSupervisor({ workspace: fixture.workspace });
  const status = await restarted.getStatus({ projectId: created.projectId });

  assert.equal(status.layoutVersion, 4);
  assert.equal(status.phase, 'ready');
  assert.deepEqual(status.episodes.map((episode) => ({
    episodeIndex: episode.episodeIndex,
    originalLabel: episode.originalLabel,
    sourceSpan: episode.sourceSpan,
    scenes: episode.scenes.map((scene) => ({
      sceneIndex: scene.sceneIndex,
      originalLabel: scene.originalLabel,
      sourceSpan: scene.sourceSpan
    }))
  })), [
    {
      episodeIndex: 1,
      originalLabel: '第10集 雾港',
      sourceSpan: { startByte: 0, endByte: 53 },
      scenes: [{
        sceneIndex: 1,
        originalLabel: '第8场 仓库',
        sourceSpan: { startByte: 16, endByte: 53 }
      }]
    },
    {
      episodeIndex: 2,
      originalLabel: '第3集 回潮',
      sourceSpan: { startByte: 53, endByte: 104 },
      scenes: [{
        sceneIndex: 2,
        originalLabel: '第2场 码头',
        sourceSpan: { startByte: 68, endByte: 104 }
      }]
    }
  ]);
  assert.match(status.sourceFingerprint, /^[a-f0-9]{64}$/u);
  assert.equal(status.sourceFrozenAt, null);

  const project = await fixture.workspace.getProject(created.projectId);
  const storage = currentScreenplayStoragePaths(projectOwnerPath(project.projectRoot, 'screenplay'));
  const manifest = JSON.parse(await readFile(storage.manifest, 'utf8'));
  const progress = JSON.parse(await readFile(storage.readingProgress, 'utf8'));
  const expectedSourceManifest = [{
    name: '雾港.txt',
    size: Buffer.byteLength(screenplay),
    sha256: createHash('sha256').update(Buffer.from(screenplay)).digest('hex')
  }];
  assert.deepEqual(manifest, {
    protocolVersion: 1,
    layoutVersion: 4,
    owner: 'screenplay-pipeline',
    sourceManifest: expectedSourceManifest,
    createdAt: '2026-08-30T01:02:03.000Z',
    updatedAt: '2026-08-30T01:02:03.000Z'
  });
  assert.equal(progress.protocolVersion, 1);
  assert.equal(progress.owner, 'screenplay-pipeline');
  assert.deepEqual(progress.sourceManifest, expectedSourceManifest);
});

test('Markdown keeps duplicate, skipped, and out-of-order labels while assigning document-order indexes', async (context) => {
  const fixture = await createFixture(context);
  const screenplay = [
    '# 第七集 风暴',
    '## 第3场 灯塔',
    '风暴逼近。',
    '## 第3场 机房',
    '警报响起。',
    '# 第二集 晴空',
    '## 场景9 天台',
    '云层散开。'
  ].join('\n');

  const created = await fixture.supervisor.createProject({
    displayName: '乱序标签',
    screenplay: { filename: 'story.MD', buffer: Buffer.from(screenplay, 'utf8') }
  });
  const status = await fixture.supervisor.getStatus({ projectId: created.projectId });

  assert.deepEqual(status.episodes.map((episode) => ({
    episodeIndex: episode.episodeIndex,
    originalLabel: episode.originalLabel,
    scenes: episode.scenes.map((scene) => ({
      sceneIndex: scene.sceneIndex,
      originalLabel: scene.originalLabel,
      episodeIndex: scene.episodeIndex
    }))
  })), [
    {
      episodeIndex: 1,
      originalLabel: '# 第七集 风暴',
      scenes: [
        { sceneIndex: 1, originalLabel: '## 第3场 灯塔', episodeIndex: 1 },
        { sceneIndex: 2, originalLabel: '## 第3场 机房', episodeIndex: 1 }
      ]
    },
    {
      episodeIndex: 2,
      originalLabel: '# 第二集 晴空',
      scenes: [{ sceneIndex: 3, originalLabel: '## 场景9 天台', episodeIndex: 2 }]
    }
  ]);
});

test('unrecognized episode or scene boundaries fail before any project is published', async (context) => {
  for (const [displayName, screenplay] of [
    ['没有边界', '这是一段没有结构标记的剧本文本。'],
    ['只有集', '第一集 起点\n没有任何场景边界。'],
    ['只有场', '第1场 客厅\n没有任何剧集边界。']
  ]) {
    const fixture = await createFixture(context);
    await assert.rejects(
      fixture.supervisor.createProject({
        displayName,
        screenplay: { filename: `${displayName}.txt`, buffer: Buffer.from(screenplay, 'utf8') }
      }),
      { code: 'SCREENPLAY_BOUNDARIES_UNRECOGNIZED' }
    );
    assert.deepEqual(await fixture.workspace.listProjects(), []);
  }
});

test('run start freezes the complete raw source fingerprint and changed bytes require a new project', async (context) => {
  const fixture = await createFixture(context);
  const original = '第一集 起点\r\n第1场 客厅\r\n门铃响起。';
  const created = await fixture.supervisor.createProject({
    displayName: '冻结来源',
    screenplay: { filename: 'source.txt', buffer: Buffer.from(original, 'utf8') }
  });
  const ready = await fixture.supervisor.getStatus({ projectId: created.projectId });

  const frozen = await fixture.supervisor.start({ projectId: created.projectId });

  assert.equal(frozen.phase, 'frozen');
  assert.equal(frozen.sourceFingerprint, ready.sourceFingerprint);
  assert.equal(frozen.sourceFrozenAt, '2026-08-30T01:02:03.000Z');
  assert.deepEqual(
    await createScreenplayPipelineSupervisor({ workspace: fixture.workspace }).getStatus({
      projectId: created.projectId
    }),
    frozen
  );

  await assert.rejects(
    fixture.workspace.importScreenplay(created.projectId, {
      filename: 'source.txt',
      buffer: Buffer.from(`${original}\n换稿追加。`, 'utf8'),
      overwrite: true
    }),
    (error) => error?.code === 'SCREENPLAY_SOURCE_CHANGED'
      && /新建项目/u.test(error.message)
  );
  assert.deepEqual(
    await fixture.supervisor.getStatus({ projectId: created.projectId }),
    frozen
  );
  assert.deepEqual(await fixture.supervisor.start({ projectId: created.projectId }), frozen);

  const project = await fixture.workspace.getProject(created.projectId);
  await writeFile(join(project.screenplayRoot, 'source.txt'), original.replaceAll('\r\n', '\n'), 'utf8');
  await assert.rejects(
    fixture.supervisor.start({ projectId: created.projectId }),
    { code: 'SCREENPLAY_SOURCE_CHANGED' }
  );
  await writeFile(join(project.screenplayRoot, 'source.txt'), '彻底换稿且不再包含任何边界。', 'utf8');
  await assert.rejects(
    fixture.supervisor.start({ projectId: created.projectId }),
    { code: 'SCREENPLAY_SOURCE_CHANGED' }
  );
  assert.deepEqual(await fixture.supervisor.getStatus({ projectId: created.projectId }), frozen);
});

test('layout 1.2 project returns LEGACY_PROJECT_UNSUPPORTED without scanning or mutating its directory', async (context) => {
  const fixture = await createFixture(context);
  const projectId = 'legacy-1-2';
  const projectRoot = join(fixture.softwareRoot, 'workspace', 'projects', projectId);
  await mkdir(join(projectRoot, 'cache', 'screenplay', 'private'), { recursive: true });
  await mkdir(join(projectRoot, '剧本'), { recursive: true });
  await writeFile(join(projectRoot, 'cache', 'screenplay', 'private', 'sentinel.json'), '{"keep":true}\n');
  await writeFile(join(projectRoot, '剧本', 'legacy.txt'), '旧项目私有剧本，不应扫描。\n');
  const before = await treeContents(projectRoot);

  await assert.rejects(
    fixture.supervisor.getStatus({ projectId }),
    { code: 'LEGACY_PROJECT_UNSUPPORTED' }
  );
  await assert.rejects(
    fixture.supervisor.start({ projectId }),
    { code: 'LEGACY_PROJECT_UNSUPPORTED' }
  );

  assert.deepEqual(await treeContents(projectRoot), before);
});

test('a published project with only one ownership document fails closed as invalid state', async (context) => {
  const fixture = await createFixture(context);
  const created = await fixture.supervisor.createProject({
    displayName: '清单缺失',
    screenplay: {
      filename: 'source.txt',
      buffer: Buffer.from('第一集 起点\n第1场 客厅\n门铃响起。')
    }
  });
  const project = await fixture.workspace.getProject(created.projectId);
  const storage = currentScreenplayStoragePaths(projectOwnerPath(project.projectRoot, 'screenplay'));
  await rm(storage.manifest);

  await assert.rejects(
    fixture.supervisor.getStatus({ projectId: created.projectId }),
    { code: 'SCREENPLAY_STATE_INVALID' }
  );
});

test('common Chinese separators and episode-scene slug lines are recognized as original labels', async (context) => {
  const fixture = await createFixture(context);
  const created = await fixture.supervisor.createProject({
    displayName: '常见场标',
    screenplay: {
      filename: 'slug-lines.md',
      buffer: Buffer.from('# 第一集：启程\n1-3 仓库 夜 内\n众人集合。\n# 第十集—归航\n10-2 码头 日 外\n船只靠岸。')
    }
  });

  const status = await fixture.supervisor.getStatus({ projectId: created.projectId });

  assert.deepEqual(status.episodes.map((episode) => ({
    originalLabel: episode.originalLabel,
    sceneLabels: episode.scenes.map((scene) => scene.originalLabel)
  })), [
    { originalLabel: '# 第一集：启程', sceneLabels: ['1-3 仓库 夜 内'] },
    { originalLabel: '# 第十集—归航', sceneLabels: ['10-2 码头 日 外'] }
  ]);
});
