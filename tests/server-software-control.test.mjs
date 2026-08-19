import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createPrototypeServer } from '../src/server/server.mjs';
import {
  acquirePipelineLock,
  acquireProjectExecutionLease,
  releaseProjectExecutionLease
} from '../engine/scripts/lib/pipeline_runtime.mjs';

const softwareDirectory = path.dirname(fileURLToPath(import.meta.url));
const engineRoot = path.resolve(softwareDirectory, '..', 'engine');
const makeRoot = () => mkdtemp(path.join(os.tmpdir(), 'ka-software-server-'));

const snapshotSourceTree = async (root) => {
  const records = [];
  const visit = async (directory, prefix = '') => {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) await visit(target, relativePath);
      else if (entry.isFile()) {
        const [info, bytes] = await Promise.all([stat(target), readFile(target)]);
        records.push({
          relativePath,
          size: info.size,
          mtimeMs: info.mtimeMs,
          hash: createHash('sha256').update(bytes).digest('hex')
        });
      } else records.push({ relativePath, unsafeType: true });
    }
  };
  await visit(root);
  return records;
};

const startSoftwareServer = async (softwareRoot, context) => {
  const server = createPrototypeServer({ softwareMode: true, softwareRoot, engineRoot });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  context.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  return `http://127.0.0.1:${server.address().port}`;
};

const jsonRequest = async (url, init = {}) => {
  const response = await fetch(url, {
    ...init,
    headers: { accept: 'application/json', ...(init.headers || {}) }
  });
  const body = await response.json();
  return { response, body };
};

const createProject = async (baseUrl, displayName) => {
  const result = await jsonRequest(`${baseUrl}/api/projects`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ displayName })
  });
  assert.equal(result.response.status, 201);
  assert.equal(result.body.ok, true);
  return result.body.data;
};

const uploadText = async (baseUrl, projectId, filename, text) => {
  const bytes = Buffer.from(text, 'utf8');
  const result = await jsonRequest(`${baseUrl}/api/projects/${projectId}/screenplay`, {
    method: 'PUT',
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'content-length': String(bytes.length),
      'x-ka-filename': encodeURIComponent(filename)
    },
    body: bytes
  });
  assert.equal(result.response.status, 201);
  assert.deepEqual(result.body.data, { projectId, filename, size: bytes.length });
};

const runSplit = async (baseUrl, projectId) => {
  const started = await jsonRequest(`${baseUrl}/api/projects/${projectId}/tasks`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'split' })
  });
  assert.equal(started.response.status, 202);
  assert.equal(started.body.data.projectId, projectId);
  assert.equal(started.body.data.action, 'split');
  const taskId = started.body.data.taskId;
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const current = await jsonRequest(`${baseUrl}/api/projects/${projectId}/tasks/${taskId}`);
    if (current.body.data.status === 'succeeded' || current.body.data.status === 'failed') return current.body.data;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  assert.fail('split task did not finish in 30 seconds');
};

test('stage timing API persists readable elapsed seconds inside the selected project state', async (context) => {
  const softwareRoot = await makeRoot();
  context.after(() => rm(softwareRoot, { recursive: true, force: true }));
  const baseUrl = await startSoftwareServer(softwareRoot, context);
  const project = await createProject(baseUrl, '计时项目');

  const initial = await jsonRequest(`${baseUrl}/api/projects/${project.projectId}/stage-timings`);
  assert.deepEqual(initial.body.data, { version: 1, projectId: project.projectId, stages: {} });
  const saved = await jsonRequest(`${baseUrl}/api/projects/${project.projectId}/stage-timings`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ stages: { analysis: 5673, 'world-overview': 473 } })
  });
  assert.equal(saved.response.status, 200);
  assert.deepEqual(saved.body.data.stages, { analysis: 5673, 'world-overview': 473 });
  const projectFile = path.join(
    softwareRoot, 'workspace', 'projects', project.projectId, '.ka', 'state', 'metrics', '阶段用时.json'
  );
  assert.deepEqual(JSON.parse(await readFile(projectFile, 'utf8')).stages, {
    analysis: 5673,
    'world-overview': 473
  });
  const restored = await jsonRequest(`${baseUrl}/api/projects/${project.projectId}/stage-timings`);
  assert.deepEqual(restored.body.data.stages, { analysis: 5673, 'world-overview': 473 });
});

test('a persisted ImageGen execution lease rejects task POST before task history is created', async (context) => {
  const softwareRoot = await makeRoot();
  context.after(() => rm(softwareRoot, { recursive: true, force: true }));
  const baseUrl = await startSoftwareServer(softwareRoot, context);
  const project = await createProject(baseUrl, '出图占用项目');
  const cacheDir = path.join(
    softwareRoot, 'workspace', 'projects', project.projectId, 'cache', 'screenplay'
  );
  const executionId = `execution-${'f'.repeat(32)}`;
  await acquireProjectExecutionLease(cacheDir, {
    executionId,
    owner: 'builtin-imagegen',
    state: 'running',
    phase: 'generation',
    label: '内置 ImageGen 批量出图',
    startedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 5 * 60 * 1000).toISOString()
  });

  const rejected = await jsonRequest(`${baseUrl}/api/projects/${project.projectId}/tasks`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'run-full-pipeline' })
  });
  assert.equal(rejected.response.status, 409);
  assert.equal(rejected.body.error.code, 'PROJECT_TASK_BUSY');
  const history = await jsonRequest(`${baseUrl}/api/projects/${project.projectId}/tasks`);
  assert.deepEqual(history.body.data.tasks, []);

  await releaseProjectExecutionLease(cacheDir, { executionId, owner: 'builtin-imagegen' });
});

test('software mode runs isolated projects from global scripts and leaves package sources unchanged', async (context) => {
  const softwareRoot = await makeRoot();
  context.after(() => rm(softwareRoot, { recursive: true, force: true }));
  const sourceRoots = [path.join(engineRoot, 'assets'), path.join(engineRoot, 'scripts')];
  const before = await Promise.all(sourceRoots.map(snapshotSourceTree));
  const baseUrl = await startSoftwareServer(softwareRoot, context);

  const initial = await jsonRequest(`${baseUrl}/api/projects`);
  assert.deepEqual(initial.body.data.projects, []);

  const [alpha, beta] = await Promise.all([
    createProject(baseUrl, '甲项目'),
    createProject(baseUrl, '乙项目')
  ]);
  assert.notEqual(alpha.projectId, beta.projectId);
  assert.equal(alpha.storageMode, 'isolated-project');
  await Promise.all([
    uploadText(baseUrl, alpha.projectId, '甲剧本.txt', '第一集 起点\n甲项目内容\n第二集 继续\n甲项目第二集\n'),
    uploadText(baseUrl, beta.projectId, '乙剧本.txt', '第一集 起点\n乙项目独有内容\n')
  ]);
  const alphaTiming = await jsonRequest(`${baseUrl}/api/projects/${alpha.projectId}/stage-timings`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ stages: { split: 1 } })
  });
  assert.equal(alphaTiming.response.status, 200);
  const alphaCacheRoot = path.join(softwareRoot, 'workspace', 'projects', alpha.projectId, 'cache');
  await Promise.all([
    writeFile(path.join(alphaCacheRoot, '阶段用时.json.tmp-regression'), '{"temporary":true}\n', 'utf8'),
    writeFile(path.join(alphaCacheRoot, '阶段用时.json.backup-regression'), '{"backup":true}\n', 'utf8')
  ]);

  const [alphaTask, betaTask] = await Promise.all([
    runSplit(baseUrl, alpha.projectId),
    runSplit(baseUrl, beta.projectId)
  ]);
  assert.equal(alphaTask.status, 'succeeded', alphaTask.log.text);
  assert.equal(betaTask.status, 'succeeded', betaTask.log.text);
  assert.equal(JSON.stringify(alphaTask).includes(engineRoot), false);
  assert.equal(JSON.stringify(betaTask).includes(engineRoot), false);

  const projectsRoot = path.join(softwareRoot, 'workspace', 'projects');
  const alphaRoot = path.join(projectsRoot, alpha.projectId);
  const betaRoot = path.join(projectsRoot, beta.projectId);
  const [alphaProgress, betaProgress, alphaManifest, betaManifest, alphaRun, betaRun] = await Promise.all([
    readFile(path.join(alphaRoot, 'cache', 'screenplay', '元数据', '阅读进度.json'), 'utf8').then(JSON.parse),
    readFile(path.join(betaRoot, 'cache', 'screenplay', '元数据', '阅读进度.json'), 'utf8').then(JSON.parse),
    readFile(path.join(alphaRoot, 'cache', 'screenplay', '元数据', 'screenplay-manifest.json'), 'utf8').then(JSON.parse),
    readFile(path.join(betaRoot, 'cache', 'screenplay', '元数据', 'screenplay-manifest.json'), 'utf8').then(JSON.parse),
    readFile(path.join(alphaRoot, 'cache', 'asset-engine', 'state', 'run.json'), 'utf8').then(JSON.parse),
    readFile(path.join(betaRoot, 'cache', 'asset-engine', 'state', 'run.json'), 'utf8').then(JSON.parse)
  ]);
  assert.deepEqual(alphaProgress.discoveredEpisodes, [1, 2]);
  assert.deepEqual(betaProgress.discoveredEpisodes, [1]);
  assert.deepEqual(alphaManifest.sourceManifest, alphaProgress.sourceManifest);
  assert.deepEqual(betaManifest.sourceManifest, betaProgress.sourceManifest);
  assert.deepEqual(alphaRun.episodes.map(({ episode }) => episode), [1, 2]);
  assert.deepEqual(betaRun.episodes.map(({ episode }) => episode), [1]);
  assert.equal(alphaRun.sourceManifest[0].name, '甲剧本.txt');
  assert.equal(betaRun.sourceManifest[0].name, '乙剧本.txt');
  assert.notEqual(alphaRun.sourceSha256, betaRun.sourceSha256);
  await Promise.all([alphaRoot, betaRoot].map((projectRoot) => (
    lstat(path.join(projectRoot, 'cache', 'screenplay', '单集原文')).then(
      () => assert.fail('新确定性编译器不得生成单集原文缓存'),
      (error) => assert.equal(error?.code, 'ENOENT')
    )
  )));
  for (const projectRoot of [alphaRoot, betaRoot]) {
    await Promise.all([
      stat(path.join(projectRoot, '剧本')).then((info) => assert.equal(info.isDirectory(), true)),
      stat(path.join(projectRoot, 'cache')).then((info) => assert.equal(info.isDirectory(), true)),
      stat(path.join(projectRoot, '输出')).then((info) => assert.equal(info.isDirectory(), true)),
      lstat(path.join(projectRoot, 'scripts')).catch((error) => {
        assert.equal(error?.code, 'ENOENT');
        return null;
      }),
      stat(path.join(projectRoot, 'assets')).then((info) => assert.equal(info.isDirectory(), true))
    ]);
  }

  const listed = await jsonRequest(`${baseUrl}/api/projects`);
  assert.equal(listed.body.data.projects.length, 2);
  assert.equal(listed.body.data.projects.some(({ projectId }) => projectId === 'current-package'), false);
  const after = await Promise.all(sourceRoots.map(snapshotSourceTree));
  assert.deepEqual(after, before);
});

test('fixed project PATCH and DELETE routes rename and remove only the bound isolated project', async (context) => {
  const softwareRoot = await makeRoot();
  context.after(() => rm(softwareRoot, { recursive: true, force: true }));
  const baseUrl = await startSoftwareServer(softwareRoot, context);
  const alpha = await createProject(baseUrl, '待修改项目');
  const beta = await createProject(baseUrl, '保留项目');
  const projectsRoot = path.join(softwareRoot, 'workspace', 'projects');
  const alphaRoot = path.join(projectsRoot, alpha.projectId);
  const betaRoot = path.join(projectsRoot, beta.projectId);
  const sharedMarker = path.join(softwareRoot, 'workspace', 'shared-assets', 'keep-shared.txt');
  await writeFile(path.join(betaRoot, '输出', 'keep.txt'), 'keep project\n');
  await writeFile(sharedMarker, 'keep shared\n');
  const metadataBefore = JSON.parse(await readFile(path.join(alphaRoot, '.ka', 'project.json'), 'utf8'));

  const wrongMethod = await jsonRequest(`${baseUrl}/api/projects/${alpha.projectId}`, { method: 'POST' });
  assert.equal(wrongMethod.response.status, 405);
  assert.equal(wrongMethod.response.headers.get('allow'), 'PATCH, DELETE');
  const extraField = await jsonRequest(`${baseUrl}/api/projects/${alpha.projectId}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ displayName: '不应采用', projectId: beta.projectId })
  });
  assert.equal(extraField.response.status, 400);
  assert.equal(extraField.body.error.code, 'INVALID_REQUEST');

  const renamed = await jsonRequest(`${baseUrl}/api/projects/${alpha.projectId}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ displayName: '已重命名项目' })
  });
  assert.equal(renamed.response.status, 200);
  assert.deepEqual(renamed.body, {
    ok: true,
    data: {
      projectId: alpha.projectId,
      displayName: '已重命名项目',
      storageMode: 'isolated-project',
      availability: 'available'
    }
  });
  assert.deepEqual(JSON.parse(await readFile(path.join(alphaRoot, '.ka', 'project.json'), 'utf8')), {
    ...metadataBefore,
    displayName: '已重命名项目'
  });

  const bodyRejected = await jsonRequest(`${baseUrl}/api/projects/${alpha.projectId}`, {
    method: 'DELETE',
    headers: { 'content-type': 'application/json' },
    body: '{}'
  });
  assert.equal(bodyRejected.response.status, 400);
  assert.equal((await lstat(alphaRoot)).isDirectory(), true);

  const cacheDir = path.join(alphaRoot, 'cache', 'screenplay');
  await mkdir(cacheDir, { recursive: true });
  const resumable = await acquirePipelineLock(path.join(cacheDir, '.pipeline.lock'), {
    kind: 'analysis_episode', key: 'episode:1', leaseMode: 'durable'
  });
  await writeFile(path.join(cacheDir, '阅读进度.json'), `${JSON.stringify({
    status: 'in_progress', currentEpisode: 1, currentSessionToken: resumable.token,
    discoveredEpisodes: [1], completedEpisodes: []
  }, null, 2)}\n`, 'utf8');

  const deleted = await jsonRequest(`${baseUrl}/api/projects/${alpha.projectId}`, { method: 'DELETE' });
  assert.equal(deleted.response.status, 200);
  assert.deepEqual(deleted.body, { ok: true, data: { projectId: alpha.projectId, deleted: true } });
  assert.equal(await lstat(alphaRoot).catch(() => null), null);
  const missing = await jsonRequest(`${baseUrl}/api/projects/${alpha.projectId}`, { method: 'DELETE' });
  assert.equal(missing.response.status, 404);
  assert.equal(missing.body.error.code, 'PROJECT_NOT_FOUND');
  assert.equal(await readFile(path.join(betaRoot, '输出', 'keep.txt'), 'utf8'), 'keep project\n');
  assert.equal(await readFile(sharedMarker, 'utf8'), 'keep shared\n');
  const listed = await jsonRequest(`${baseUrl}/api/projects`);
  assert.deepEqual(listed.body.data.projects.map(({ projectId }) => projectId), [beta.projectId]);
});

test('project task history can be restored and deletion is accepted only after pause or completion', async (context) => {
  const softwareRoot = await makeRoot();
  context.after(() => rm(softwareRoot, { recursive: true, force: true }));
  const baseUrl = await startSoftwareServer(softwareRoot, context);
  const project = await createProject(baseUrl, '运行中项目');
  await uploadText(baseUrl, project.projectId, '运行中.txt', '第一集 开始\n任务内容\n');
  const started = await jsonRequest(`${baseUrl}/api/projects/${project.projectId}/tasks`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'split' })
  });
  assert.equal(started.response.status, 202);

  const uploadRejected = await jsonRequest(`${baseUrl}/api/projects/${project.projectId}/screenplay`, {
    method: 'PUT',
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'content-length': '7',
      'x-ka-filename': encodeURIComponent('并发上传.txt')
    },
    body: Buffer.from('blocked')
  });
  assert.equal(uploadRejected.response.status, 409);
  assert.equal(uploadRejected.body.error.code, 'PROJECT_TASK_BUSY');

  const rejected = await jsonRequest(`${baseUrl}/api/projects/${project.projectId}`, { method: 'DELETE' });
  assert.equal(rejected.response.status, 409);
  assert.equal(rejected.body.error.code, 'PROJECT_TASK_BUSY');
  const taskId = started.body.data.taskId;
  const history = await jsonRequest(`${baseUrl}/api/projects/${project.projectId}/tasks`);
  assert.equal(history.response.status, 200);
  assert.equal(history.body.data.tasks.some((task) => task.taskId === taskId), true);
  const paused = await jsonRequest(`${baseUrl}/api/projects/${project.projectId}/tasks/${taskId}`, { method: 'DELETE' });
  assert.equal(paused.response.status, 200);
  assert.equal(['paused', 'succeeded'].includes(paused.body.data.status), true);
  const deleted = await jsonRequest(`${baseUrl}/api/projects/${project.projectId}`, { method: 'DELETE' });
  assert.equal(deleted.response.status, 200);
});

test('project mutation routes are unavailable for legacy-root mode', async (context) => {
  const server = createPrototypeServer({ softwareMode: false, installationRoot: engineRoot });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  context.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const result = await jsonRequest(`${baseUrl}/api/projects/current-package`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ displayName: '不允许修改' })
  });
  assert.equal(result.response.status, 404);
  assert.equal(result.body.error.code, 'NOT_FOUND');
});

test('software control API rejects arbitrary actions, path-like ids, unsupported files, and writes in legacy mode', async (context) => {
  const softwareRoot = await makeRoot();
  context.after(() => rm(softwareRoot, { recursive: true, force: true }));
  const baseUrl = await startSoftwareServer(softwareRoot, context);
  const project = await createProject(baseUrl, '安全项目');

  const arbitrary = await jsonRequest(`${baseUrl}/api/projects/${project.projectId}/tasks`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'run-any-command' })
  });
  assert.equal(arbitrary.response.status, 400);
  assert.equal(arbitrary.body.error.code, 'ACTION_NOT_ALLOWED');
  const unsafeFile = await jsonRequest(`${baseUrl}/api/projects/${project.projectId}/screenplay`, {
    method: 'PUT',
    headers: { 'content-type': 'application/octet-stream', 'content-length': '1', 'x-ka-filename': encodeURIComponent('../escape.exe') },
    body: Buffer.from('x')
  });
  assert.equal(unsafeFile.response.status, 400);
  assert.equal(unsafeFile.body.ok, false);
  const traversal = await jsonRequest(`${baseUrl}/api/projects/%2e%2e/tasks/task-nope`);
  assert.notEqual(traversal.response.status, 200);
  assert.equal(traversal.body.ok, false);
});
