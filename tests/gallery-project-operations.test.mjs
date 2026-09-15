import assert from 'node:assert/strict';
import test from 'node:test';

import { createGalleryProjectOperations } from '../src/server/gallery/project-operations.mjs';

const createFixture = ({ cached = null } = {}) => {
  const calls = [];
  const prepared = Object.freeze({
    id: 'project-1', projectRoot: 'project-root', rootIdentity: 'root-1', kind: 'prepared'
  });
  const reconciled = Object.freeze({
    id: 'project-1', projectRoot: 'project-root', rootIdentity: 'root-1', kind: 'reconciled'
  });
  const indexCache = new Map(cached ? [['project-1', cached]] : []);
  const operations = createGalleryProjectOperations({
    assertProjectId: (projectId) => {
      calls.push(['assert', projectId]);
      return projectId;
    },
    prepare: async () => prepared,
    indexCache,
    preparedLayouts: new Map(),
    reconcileInternal: async (value, options) => {
      calls.push(['reconcile', value, options]);
      return reconciled;
    },
    serializeWithCacheSafety: async (id, operation, options) => {
      calls.push(['serialize', id, options]);
      return operation(prepared);
    }
  });
  return { calls, operations, prepared, reconciled };
};

test('cached project reads reuse a valid context without reconciliation', async () => {
  const cached = Object.freeze({
    id: 'project-1', projectRoot: 'project-root', rootIdentity: 'root-1', kind: 'cached'
  });
  const { calls, operations } = createFixture({ cached });

  const result = await operations.read('project-1', (context) => context.kind);

  assert.equal(result, 'cached');
  assert.equal(calls.some(([name]) => name === 'reconcile'), false);
  assert.deepEqual(calls.find(([name]) => name === 'serialize'), ['serialize', 'project-1', undefined]);
});

test('reconciled and source reads select the same stored-index behavior as before', async () => {
  for (const [freshness, allowStored] of [['reconciled', true], ['source', false]]) {
    const { calls, operations, prepared, reconciled } = createFixture({ cached: { stale: true } });

    const result = await operations.read('project-1', (context) => context.kind, { freshness });

    assert.equal(result, 'reconciled');
    assert.deepEqual(calls.find(([name]) => name === 'reconcile'), [
      'reconcile', prepared, { allowStored }
    ]);
    assert.deepEqual(calls.find(([name]) => name === 'serialize'), [
      'serialize', 'project-1', { invalidateOnError: true }
    ]);
  }
});

test('project changes own serialization, reconciliation and root checkpoints', async () => {
  const { calls, operations, prepared, reconciled } = createFixture();

  const result = await operations.change('project-1', async ({ id, projectRoot, checkpoint, reconcile }) => {
    assert.equal(id, 'project-1');
    assert.equal(projectRoot, 'project-root');
    await checkpoint();
    const context = await reconcile({ allowStored: true, registeringSourcePath: 'output/a.png' });
    await checkpoint(context);
    return context.projectRoot;
  });

  assert.equal(result, 'project-root');
  assert.deepEqual(calls.find(([name]) => name === 'serialize'), [
    'serialize', 'project-1', { invalidateOnError: true }
  ]);
  assert.deepEqual(calls.find(([name]) => name === 'reconcile'), [
    'reconcile', prepared, { allowStored: true, registeringSourcePath: 'output/a.png' }
  ]);
});

test('existing project reads never rebuild a missing committed context', async () => {
  const { calls, operations } = createFixture();

  const result = await operations.read('project-1', () => 'unreachable', {
    freshness: 'existing',
    onMissing: () => 'deferred'
  });

  assert.equal(result, 'deferred');
  assert.equal(calls.some(([name]) => name === 'reconcile'), false);
});
