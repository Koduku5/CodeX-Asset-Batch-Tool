import assert from 'node:assert/strict';
import test from 'node:test';
import { resolve } from 'node:path';
import { createServer } from 'vite';

const indexItem = (key, sourceOrder, productionState = 'missing') => ({
  key, assetId: null, draftAssetId: key, assetName: key.toUpperCase(),
  entityId: `entity-${key}`, entityName: key.toUpperCase(), category: 'characters',
  sourceOrder, isReuse: false, reviewState: 'ready', productionState,
});

const production = (revision = 'production-1') => ({
  phase: 'editing', revision, canGenerate: false, canRetry: false, blockedReason: null,
  progress: { total: 2, completed: 2, failed: 0 }, error: null,
  world: { state: 'ready' }, notes: { total: 2, ready: 2, generating: 0, failed: 0, stale: 0, missing: 0 },
  lock: { state: 'idle', canLock: true, blockedReason: null, error: null, operationId: null, result: null },
});

const index = (revision = 'index-1', items = [indexItem('a', 1), indexItem('b', 2)]) => ({
  schemaVersion: 1, projectId: 'project-1', revision, sourceKind: 'draft',
  assetCount: items.length, categoryCounts: { characters: items.length }, items,
  review: { available: true, canInitialize: false, canEdit: true, unresolvedCount: 0,
    sourceRevision: { revisionId: 'review-1', draftHash: 'hash-1' }, canUndo: false, cases: [] },
  production: production(),
});

const world = (revision = 'production-1', text = '完整世界观') => ({
  schemaVersion: 1, projectId: 'project-1', revision,
  world: { state: 'ready', canEdit: true, error: null, text, genre: '奇幻' },
  worldOverview: { text, genre: '奇幻', revision },
});

test('production workbench read session owns one coherent snapshot and every server delta merge', async () => {
  const server = await createServer({ configFile: false, appType: 'custom', logLevel: 'silent',
    root: resolve('.'), server: { middlewareMode: true, watch: null } });
  try {
    const { reduceProductionWorkbenchReadSession } = await server.ssrLoadModule(
      '/src/ui/features/workbench/production-workbench-read-session.ts');

    let snapshot = reduceProductionWorkbenchReadSession(null, { type: 'read-completed', index: index(), world: world() });
    assert.equal(snapshot.projectId, 'project-1');
    assert.equal(snapshot.index.items.length, 2);
    assert.equal(snapshot.production.world.text, '完整世界观');
    assert.equal(snapshot.production.assetsByKey.a.state, 'missing');
    assert.equal('assets' in snapshot, false, 'the session does not invent lightweight full assets');
    assert.equal('review' in snapshot, false, 'review summary stays authoritative in the index');

    const withoutWorld = reduceProductionWorkbenchReadSession(null, { type: 'read-completed', index: index(), world: null });
    assert.equal(withoutWorld.production.world.text, '', 'the queue remains readable when the optional world projection is unavailable');
    assert.equal(withoutWorld.worldOverview, null);

    assert.throws(() => reduceProductionWorkbenchReadSession(null, {
      type: 'read-completed', index: index(), world: { ...world(), projectId: 'project-2' },
    }), /不属于同一项目/u);

    snapshot = reduceProductionWorkbenchReadSession(snapshot, {
      type: 'status-observed', status: {
        schemaVersion: 1, projectId: 'project-1', sourceKind: 'draft', revision: 'index-1', assetCount: 2,
        review: { available: true, canInitialize: false, canEdit: true, unresolvedCount: 0, sourceRevision: null },
        production: { ...production('production-2'), phase: 'generating', progress: { total: 2, completed: 1, failed: 0 },
          world: { state: 'generating' }, lock: { ...production().lock, state: 'publishing', operationId: 'lock-1' } },
        active: true, pollAfterMs: 1500,
      },
    });
    assert.equal(snapshot.production.phase, 'generating');
    assert.equal(snapshot.production.world.text, '完整世界观');
    assert.equal(snapshot.production.world.state, 'generating');

    snapshot = reduceProductionWorkbenchReadSession(snapshot, { type: 'production-saved', delta: {
      schemaVersion: 1, projectId: 'project-1', kind: 'asset', production: production('production-3'),
      workspace: { key: 'a', productionNotes: '保存后的说明', production: {
        revision: 'production-3', status: { state: 'ready', canEdit: true, error: null },
      } },
    } });
    assert.equal(snapshot.production.assetsByKey.a.state, 'ready');
    assert.equal(snapshot.index.items.find(item => item.key === 'a').productionState, 'ready');

    snapshot = reduceProductionWorkbenchReadSession(snapshot, { type: 'production-saved', delta: {
      schemaVersion: 1, projectId: 'project-1', kind: 'world', production: {
        ...production('production-4'), world: { state: 'ready', canEdit: true, error: null, text: '保存后的世界观', genre: '都市' },
      },
    } });
    assert.equal(snapshot.production.world.text, '保存后的世界观');
    assert.equal(snapshot.worldOverview.text, '保存后的世界观');

    const changeSet = { projectId: 'project-1', index: {
      revision: 'index-2', sourceKind: 'draft', assetCount: 2, categoryCounts: { characters: 2 },
      review: { ...snapshot.index.review, canUndo: true }, production: production('production-4'),
      removedKeys: ['a'], upserts: [indexItem('c', 1, 'ready')],
    } };
    snapshot = reduceProductionWorkbenchReadSession(snapshot, { type: 'review-changed', changeSet });
    snapshot = reduceProductionWorkbenchReadSession(snapshot, { type: 'review-changed', changeSet });
    assert.deepEqual(snapshot.index.items.map(item => item.key), ['c', 'b'], 'replayed changes stay idempotent');
    assert.equal(snapshot.production.world.text, '保存后的世界观');

    snapshot = reduceProductionWorkbenchReadSession(snapshot, {
      type: 'index-refreshed', index: index('index-3', [indexItem('c', 1, 'ready')]),
    });
    assert.equal(snapshot.production.world.text, '保存后的世界观');
    assert.equal(snapshot.index.revision, 'index-3');

    snapshot = reduceProductionWorkbenchReadSession(snapshot, { type: 'production-locked', delta: {
      schemaVersion: 1, projectId: 'project-1', kind: 'lock', operationId: 'lock-1',
      index: index('index-locked', [indexItem('c', 1, 'ready')]),
      world: world('production-locked', '锁定后的世界观'),
      lock: { state: 'published', canLock: false, blockedReason: null, error: null, operationId: 'lock-1',
        result: { workbookPath: 'output/assets.xlsx', assetCount: 1, formalAssetsSha256: 'assets-hash', workbookSha256: 'workbook-hash' } },
      keyMappings: [], invalidatedKeys: [],
    } });
    assert.equal(snapshot.index.revision, 'index-locked');
    assert.equal(snapshot.production.world.text, '锁定后的世界观');
    assert.equal(snapshot.production.lock.result.workbookPath, 'output/assets.xlsx');
  } finally { await server.close(); }
});
