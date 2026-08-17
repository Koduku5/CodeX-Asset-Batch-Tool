import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';

import {
  createPendingAssetService,
  PendingAssetServiceError
} from '../src/server/pending-asset-service.mjs';
import { runWithProjectExecutionContext } from '../engine/scripts/lib/pipeline_runtime.mjs';

const SOFTWARE_SCRIPTS_ROOT = resolve('engine', 'scripts');
const materializedRuntime = async () => ({ scriptsRoot: SOFTWARE_SCRIPTS_ROOT });

const writeJson = async (root, parts, value) => {
  const target = join(root, ...parts);
  await mkdir(join(target, '..'), { recursive: true });
  await writeFile(target, JSON.stringify(value), 'utf8');
};

const sourceManifest = [{ name: '测试剧本.txt', size: 12, sha256: 'a'.repeat(64) }];
const worldOverview = {
  version: 2,
  content: '完整世界观',
  factsFingerprint: 'b'.repeat(64),
  coverageFingerprint: 'c'.repeat(64),
  finalizedAt: '2026-08-06T00:00:00Z'
};

const makeProject = async () => {
  const root = await mkdtemp(join(tmpdir(), 'ka-pending-service-'));
  const draft = {
    assetName: '《那时的我们》项目赵总', aliases: ['赵总'], faction: '项目组｜管理层',
    scriptSetting: '第 30 集出场。', firstRequiredEpisode: 30, firstRequiredOrder: 4
  };
  await Promise.all([
    writeJson(root, ['cache', '待确认记录.json'], [
      {
        pendingId: 'PENDING-CHAR-0123456789abcdef', status: 'pending', candidate: draft.assetName,
        proposedCategory: 'characters', firstRequiredEpisode: 30, firstRequiredOrder: 4,
        issue: '称呼冲突', conflicts: [{ assetId: 'CHAR-001-EP1', assetName: '赵媛', sharedValue: '赵总' }],
        draftAsset: draft
      },
      {
        pendingId: 'PENDING-CHAR-fedcba9876543210', status: 'resolved', decision: 'independent',
        candidate: '年轻韩烈', proposedCategory: 'characters', firstRequiredEpisode: 18,
        firstRequiredOrder: 2, conflicts: [],
        draftAsset: {
          assetName: '年轻韩烈', aliases: [], faction: '求生者｜玩家', scriptSetting: '脸上有疤。',
          firstRequiredEpisode: 18, firstRequiredOrder: 2
        },
        finalAsset: {
          assetName: '年轻韩烈', aliases: [], faction: '求生者｜玩家', scriptSetting: '脸上有疤。',
          firstRequiredEpisode: 18, firstRequiredOrder: 2
        }
      }
    ]),
    writeJson(root, ['cache', '阅读进度.json'], {
      status: 'complete', sourceManifest, discoveredEpisodes: [1, 30], completedEpisodes: [1, 30]
    }),
    writeJson(root, ['cache', '世界观总览.json'], worldOverview),
    writeJson(root, ['cache', '累计记录', '角色记录.json'], [{
      assetId: 'CHAR-001-EP1', assetName: '赵媛', aliases: ['赵总'], faction: '启明集团｜管理层',
      scriptSetting: '第 1 集出场。', firstRequiredEpisode: 1, firstRequiredOrder: 1
    }])
  ]);
  return root;
};

const fakeChild = (receipt, captured) => {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new Writable({
    write(chunk, _encoding, callback) {
      captured.push(chunk.toString('utf8'));
      callback();
    }
  });
  child.kill = () => true;
  process.nextTick(() => {
    child.stdout.write(JSON.stringify(receipt));
    child.stdout.end();
    child.emit('close', 0);
  });
  return child;
};

test('pending asset service exposes ready drafts and submits through the project runtime', async (t) => {
  const root = await makeProject();
  t.after(() => rm(root, { recursive: true, force: true }));
  const captured = [];
  const materialized = [];
  const guarded = [];
  const spawned = [];
  const executionId = `execution-${'a'.repeat(32)}`;
  const service = createPendingAssetService({
    resolveProjectRoot: async () => root,
    materializeProjectRuntime: async ({ projectId }) => {
      materialized.push(projectId);
      return { scriptsRoot: SOFTWARE_SCRIPTS_ROOT };
    },
    withProjectIdle: async (projectId, operation) => {
      guarded.push(projectId);
      return runWithProjectExecutionContext({ executionId, owner: 'server-operation' }, operation);
    },
    environment: { Path: 'C:\\trusted-runtime', KA_PROJECT_EXECUTION_ID: `execution-${'b'.repeat(32)}`, PRIVATE_CHILD_SECRET: 'no' },
    spawnImpl: (...args) => { spawned.push(args); return fakeChild({ ok: true, finalized: false, remaining: 0 }, captured); }
  });
  const state = await service.getState({ projectId: 'project-a' });
  assert.equal(state.ready, true);
  assert.equal(state.pendingCount, 1);
  assert.deepEqual(state.sourceManifest, sourceManifest);
  assert.match(state.worldOverviewFingerprint, /^[0-9a-f]{64}$/u);
  assert.match(state.decisionRevision, /^[0-9a-f]{64}$/u);
  assert.equal(state.items[0].draftAsset.firstRequiredEpisode, 30);
  assert.deepEqual(state.targets.map((target) => target.targetKind), ['asset', 'pending']);
  assert.equal(state.targets[0].assetId, 'CHAR-001-EP1');
  assert.equal(state.targets[1].pendingId, 'PENDING-CHAR-fedcba9876543210');
  assert.equal(Object.hasOwn(state.targets[1], 'assetId'), false);
  const receipt = await service.resolvePending({
    projectId: 'project-a',
    decision: { pendingId: state.items[0].pendingId, decision: 'exclude', resolution: '人工排除' }
  });
  assert.equal(receipt.projectId, 'project-a');
  assert.deepEqual(materialized, ['project-a']);
  assert.deepEqual(guarded, ['project-a']);
  assert.deepEqual(spawned[0][2].env, { Path: 'C:\\trusted-runtime', KA_PROJECT_EXECUTION_ID: executionId });
  assert.equal(JSON.parse(captured.join('')).decision, 'exclude');
  assert.equal(JSON.parse(captured.join('')).operation, 'save');
  assert.deepEqual(JSON.parse(captured.join('')).expectedSourceManifest, sourceManifest);
});

test('pending asset service transmits explicit save, undo, and finalize CAS operations', async (t) => {
  const root = await makeProject();
  t.after(() => rm(root, { recursive: true, force: true }));
  const captured = [];
  const service = createPendingAssetService({
    resolveProjectRoot: async () => root,
    materializeProjectRuntime: materializedRuntime,
    spawnImpl: () => fakeChild({ ok: true, finalized: false, operation: 'save' }, captured)
  });
  const state = await service.getState({ projectId: 'project-a' });
  const expected = {
    expectedSourceManifest: state.sourceManifest,
    expectedWorldOverviewFingerprint: state.worldOverviewFingerprint,
    expectedDecisionRevision: state.decisionRevision
  };
  await service.resolvePending({
    projectId: 'project-a',
    decision: {
      operation: 'save', pendingId: state.items[0].pendingId,
      decision: 'exclude', resolution: '人工排除', ...expected
    }
  });
  await service.resolvePending({
    projectId: 'project-a',
    decision: { operation: 'undo', pendingId: state.items[0].pendingId, ...expected }
  });
  await service.resolvePending({
    projectId: 'project-a',
    decision: { operation: 'finalize', ...expected }
  });
  assert.deepEqual(captured.map((value) => JSON.parse(value).operation), ['save', 'undo', 'finalize']);
  assert.deepEqual(JSON.parse(captured[2]), { operation: 'finalize', ...expected });
});

test('pending asset service enforces target kind and final-record decision matrix', async (t) => {
  const root = await makeProject();
  t.after(() => rm(root, { recursive: true, force: true }));
  const captured = [];
  const service = createPendingAssetService({
    resolveProjectRoot: async () => root,
    materializeProjectRuntime: materializedRuntime,
    spawnImpl: () => fakeChild({ ok: true, finalized: false }, captured)
  });
  const state = await service.getState({ projectId: 'project-a' });
  const expected = {
    expectedSourceManifest: state.sourceManifest,
    expectedWorldOverviewFingerprint: state.worldOverviewFingerprint,
    expectedDecisionRevision: state.decisionRevision
  };
  await service.resolvePending({
    projectId: 'project-a',
    decision: {
      operation: 'save', pendingId: state.items[0].pendingId, decision: 'merge',
      resolution: '复用未来资产', targetPendingId: state.targets[1].pendingId, ...expected
    }
  });
  await service.resolvePending({
    projectId: 'project-a',
    decision: {
      operation: 'save', pendingId: state.items[0].pendingId, decision: 'new_form',
      resolution: '同实体新形态', targetAssetId: state.targets[0].assetId,
      finalAsset: state.items[0].draftAsset, ...expected
    }
  });
  assert.equal(Object.hasOwn(JSON.parse(captured[0]), 'finalAsset'), false);
  assert.equal(JSON.parse(captured[1]).decision, 'new_form');
  await assert.rejects(service.resolvePending({
    projectId: 'project-a',
    decision: {
      operation: 'save', pendingId: state.items[0].pendingId, decision: 'merge',
      resolution: '混用目标', targetAssetId: state.targets[0].assetId,
      targetPendingId: state.targets[1].pendingId, ...expected
    }
  }), (error) => error instanceof PendingAssetServiceError && error.code === 'INVALID_PENDING_DECISION');
  await assert.rejects(service.resolvePending({
    projectId: 'project-a',
    decision: {
      operation: 'save', pendingId: state.items[0].pendingId, decision: 'new_form',
      resolution: '伪造实体编号', targetAssetId: state.targets[0].assetId,
      finalAsset: { ...state.items[0].draftAsset, entityId: 'ENTITY-999999' }, ...expected
    }
  }), (error) => error instanceof PendingAssetServiceError && error.code === 'INVALID_PENDING_DECISION');
});

test('legacy final decision is saved and then finalized under one project-idle guard', async (t) => {
  const root = await makeProject();
  t.after(() => rm(root, { recursive: true, force: true }));
  const captured = [];
  const receipts = [
    { ok: true, finalized: false, readyToFinalize: true, decisionRevision: 'd'.repeat(64) },
    { ok: true, finalized: true, appliedCount: 1 }
  ];
  let guarded = 0;
  const service = createPendingAssetService({
    resolveProjectRoot: async () => root,
    materializeProjectRuntime: materializedRuntime,
    withProjectIdle: async (_projectId, operation) => { guarded += 1; return operation(); },
    spawnImpl: () => fakeChild(receipts.shift(), captured)
  });
  const receipt = await service.resolvePending({
    projectId: 'project-a',
    decision: { pendingId: 'PENDING-CHAR-0123456789abcdef', decision: 'exclude', resolution: '人工排除' }
  });
  assert.equal(receipt.finalized, true);
  assert.equal(guarded, 1);
  assert.deepEqual(captured.map((value) => JSON.parse(value).operation), ['save', 'finalize']);
  assert.equal(JSON.parse(captured[1]).expectedDecisionRevision, 'd'.repeat(64));
});

test('pending asset service refuses confirmation while the project task is active', async (t) => {
  const root = await makeProject();
  t.after(() => rm(root, { recursive: true, force: true }));
  const service = createPendingAssetService({
    resolveProjectRoot: async () => root,
    materializeProjectRuntime: materializedRuntime,
    withProjectIdle: async () => { const error = new Error('busy'); error.code = 'PROJECT_TASK_BUSY'; throw error; },
    spawnImpl: () => { throw new Error('must not spawn'); }
  });
  await assert.rejects(service.resolvePending({
    projectId: 'project-a',
    decision: { pendingId: 'PENDING-CHAR-0123456789abcdef', decision: 'exclude', resolution: '人工排除' }
  }), (error) => {
    assert.equal(error instanceof PendingAssetServiceError, true);
    assert.equal(error.code, 'PROJECT_TASK_BUSY');
    return true;
  });
});

test('pending timeout waits for forced process-tree termination before releasing the project guard', async (t) => {
  const root = await makeProject();
  t.after(() => rm(root, { recursive: true, force: true }));
  const events = [];
  let child;
  const service = createPendingAssetService({
    resolveProjectRoot: async () => root,
    materializeProjectRuntime: materializedRuntime,
    timeoutMs: 5,
    withProjectIdle: async (_projectId, operation) => {
      events.push('guard-enter');
      try {
        return await operation();
      } finally {
        events.push('guard-release');
      }
    },
    spawnImpl: () => {
      child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.stdin = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
      child.kill = () => true;
      return child;
    },
    terminateProcessTreeImpl: (selected, options) => {
      assert.equal(selected, child);
      assert.deepEqual(options, { force: true });
      events.push('terminate-tree');
      const killer = new EventEmitter();
      setTimeout(() => {
        events.push('child-close');
        selected.emit('close', 1);
      }, 5);
      setTimeout(() => {
        events.push('tree-close');
        killer.emit('close', 0);
      }, 10);
      return killer;
    }
  });

  await assert.rejects(service.resolvePending({
    projectId: 'project-a',
    decision: { pendingId: 'PENDING-CHAR-0123456789abcdef', decision: 'exclude', resolution: '人工排除' }
  }), (error) => error instanceof PendingAssetServiceError && error.code === 'PENDING_RESOLUTION_TIMEOUT');
  assert.deepEqual(events, [
    'guard-enter', 'terminate-tree', 'child-close', 'tree-close', 'guard-release'
  ]);
});
