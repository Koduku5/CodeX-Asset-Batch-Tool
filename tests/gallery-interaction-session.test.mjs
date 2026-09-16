import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createGalleryInteractionState,
  createGalleryRefreshSession,
  reduceGalleryInteractionState,
} from '../src/ui/features/gallery/gallery-interaction-session.mjs';

const asset = Object.freeze({ assetId: 'asset-1', currentImageId: 'image-1' });

test('gallery interaction session keeps one active surface and its target together', () => {
  const initial = createGalleryInteractionState('gallery');
  const lightbox = reduceGalleryInteractionState(initial, {
    type: 'open-lightbox',
    assetId: asset.assetId,
    imageId: asset.currentImageId,
  });
  assert.deepEqual(lightbox.surface, {
    kind: 'lightbox',
    assetId: asset.assetId,
    initialImageId: asset.currentImageId,
  });

  const revision = reduceGalleryInteractionState(lightbox, {
    type: 'open-revision',
    target: { asset, imageId: asset.currentImageId, label: '角色 · 原始版本' },
  });
  assert.deepEqual(revision.surface, {
    kind: 'revision',
    target: { asset, imageId: asset.currentImageId, label: '角色 · 原始版本' },
  });
  assert.deepEqual(
    reduceGalleryInteractionState(revision, { type: 'close-surface' }).surface,
    { kind: 'browse' },
  );
});

test('gallery interaction session resets all transient navigation for a new context', () => {
  const binding = reduceGalleryInteractionState(createGalleryInteractionState('gallery'), {
    type: 'open-binding',
    request: { externalAssetId: 'external-1', targetAsset: null },
  });
  const reset = reduceGalleryInteractionState(binding, {
    type: 'reset',
    initialSurface: 'trash',
  });
  assert.deepEqual(reset, {
    browse: { organized: false, entityId: null },
    reviewMode: false,
    surface: { kind: 'trash' },
  });
});

test('gallery interaction session keeps browse mode and entity focus coherent', () => {
  const initial = createGalleryInteractionState('gallery');
  assert.deepEqual(initial.browse, { organized: false, entityId: null });

  const ignoredFocus = reduceGalleryInteractionState(initial, {
    type: 'set-browse-entity',
    entityId: 'entity-hidden',
  });
  assert.equal(ignoredFocus, initial);

  const organized = reduceGalleryInteractionState(initial, {
    type: 'set-organized',
    enabled: true,
  });
  const focused = reduceGalleryInteractionState(organized, {
    type: 'set-browse-entity',
    entityId: 'entity-1',
  });
  assert.deepEqual(focused.browse, { organized: true, entityId: 'entity-1' });

  const filtered = reduceGalleryInteractionState(focused, { type: 'reset-browse-entity' });
  assert.deepEqual(filtered.browse, { organized: true, entityId: null });

  const refocused = reduceGalleryInteractionState(filtered, {
    type: 'set-browse-entity',
    entityId: 'entity-2',
  });
  const reset = reduceGalleryInteractionState(refocused, {
    type: 'reset',
    initialSurface: 'gallery',
  });
  assert.deepEqual(reset.browse, { organized: true, entityId: null });

  const flat = reduceGalleryInteractionState(refocused, {
    type: 'set-organized',
    enabled: false,
  });
  assert.deepEqual(flat.browse, { organized: false, entityId: null });
});

test('entering review mode closes transient surfaces and later dialogs preserve the page mode', () => {
  const derivation = reduceGalleryInteractionState(createGalleryInteractionState('gallery'), {
    type: 'open-derivation',
    target: { asset, imageId: asset.currentImageId },
  });
  const review = reduceGalleryInteractionState(derivation, {
    type: 'set-review-mode',
    enabled: true,
  });
  assert.deepEqual(review, {
    browse: { organized: false, entityId: null },
    reviewMode: true,
    surface: { kind: 'browse' },
  });

  const imported = reduceGalleryInteractionState(review, {
    type: 'open-import',
    boundAsset: asset,
  });
  assert.equal(imported.reviewMode, true);
  assert.deepEqual(imported.surface, { kind: 'import', boundAsset: asset });
});

test('import continuation waits for an imported selection before opening derivation', () => {
  const waiting = reduceGalleryInteractionState(createGalleryInteractionState('gallery'), {
    type: 'wait-for-imported-selection',
    imageIds: ['image-new'],
  });
  assert.deepEqual(waiting.surface, {
    kind: 'waiting-for-imported-selection',
    imageIds: ['image-new'],
  });

  const unavailable = reduceGalleryInteractionState(waiting, {
    type: 'selected-images-available',
    imageIds: ['image-other'],
  });
  assert.equal(unavailable, waiting);

  const ready = reduceGalleryInteractionState(waiting, {
    type: 'selected-images-available',
    imageIds: ['image-new'],
  });
  assert.deepEqual(ready.surface, { kind: 'derivation', target: null });
});

test('gallery refresh session owns every cache and shared-view refresh policy', async () => {
  const calls = [];
  const session = createGalleryRefreshSession(() => ({
    clearSelection: () => calls.push('clear-selection'),
    invalidateDetails: () => calls.push('invalidate-details'),
    markHistoriesStale: () => calls.push('stale-histories'),
    invalidateBrowse: async () => { calls.push('invalidate-browse'); },
    refreshBrowse: async () => { calls.push('refresh-browse'); },
    notifySharedViews: async () => { calls.push('notify-shared-views'); },
    refreshRevisionBatches: async () => { calls.push('refresh-revision-batches'); },
    refreshDerivationBatches: () => calls.push('refresh-derivation-batches'),
    showOnlyType: (assetType) => calls.push(`show-type:${assetType}`),
    ensureAsset: async (assetId) => { calls.push(`ensure-asset:${assetId}`); },
    selectImages: (imageIds) => calls.push(`select-images:${imageIds.join(',')}`),
    dispatchInteraction: (event) => calls.push(`dispatch:${event.type}:${event.imageIds.join(',')}`),
    notify: (message) => calls.push(`notify:${message}`),
  }));

  await session.run('manual');
  assert.deepEqual(calls.splice(0), ['clear-selection', 'refresh-browse']);

  await session.run('gallery-structure-changed');
  assert.deepEqual(calls.splice(0), [
    'invalidate-details',
    'invalidate-browse',
    'notify-shared-views',
  ]);

  await session.run('images-produced');
  assert.deepEqual(calls.splice(0), [
    'stale-histories',
    'invalidate-browse',
    'notify-shared-views',
  ]);

  await session.run('current-image-changed');
  assert.deepEqual(calls.splice(0), ['invalidate-browse', 'notify-shared-views']);

  await session.run('revision-batch-created');
  assert.deepEqual(calls.splice(0), [
    'clear-selection',
    'stale-histories',
    'invalidate-browse',
    'notify-shared-views',
    'refresh-revision-batches',
  ]);

  await session.run('derivation-batch-created');
  assert.deepEqual(calls.splice(0), [
    'refresh-derivation-batches',
    'clear-selection',
    'stale-histories',
    'invalidate-browse',
    'notify-shared-views',
    'refresh-revision-batches',
  ]);

  await session.run('images-imported', {
    mode: 'bound',
    assetIds: ['asset-bound'],
    imageIds: ['image-bound'],
  });
  assert.deepEqual(calls.splice(0), [
    'invalidate-details',
    'invalidate-browse',
    'notify-shared-views',
  ]);

  await session.run('images-imported', {
    mode: 'external',
    assetIds: ['asset-1', 'asset-2'],
    imageIds: ['image-1', 'image-2'],
  });
  assert.deepEqual(calls.splice(0), [
    'invalidate-details',
    'invalidate-browse',
    'notify-shared-views',
    'show-type:external',
    'ensure-asset:asset-1',
    'ensure-asset:asset-2',
    'select-images:image-1,image-2',
  ]);

  await session.run('continue-imported-derivation', {
    imageIds: ['image-1', 'image-2'],
  });
  assert.deepEqual(calls.splice(0), [
    'show-type:external',
    'select-images:image-1,image-2',
    'dispatch:wait-for-imported-selection:image-1,image-2',
    'notify:正在载入新导入的外部资产，随后打开衍生生成',
  ]);
  await assert.rejects(() => session.run('unknown'), /未知的图库刷新原因/u);
});

test('gallery refresh session owns terminal revision observation history', async () => {
  const calls = [];
  const session = createGalleryRefreshSession(() => ({
    clearSelection: () => {},
    invalidateDetails: () => {},
    markHistoriesStale: () => calls.push('stale-histories'),
    invalidateBrowse: async () => { calls.push('invalidate-browse'); },
    refreshBrowse: async () => {},
    notifySharedViews: async () => { calls.push('notify-shared-views'); },
    refreshRevisionBatches: async () => {},
    refreshDerivationBatches: () => {},
    showOnlyType: () => {},
    ensureAsset: async () => {},
    selectImages: () => {},
    dispatchInteraction: () => {},
    notify: () => {},
  }));
  const active = { batchId: 'batch-active', runtimeStatus: 'active', updatedAt: '2026-09-16T10:00:00Z' };
  const completed = { batchId: 'batch-1', runtimeStatus: 'completed', updatedAt: '2026-09-16T10:01:00Z' };

  await session.run('revision-snapshot-observed', { open: false, batches: [completed] });
  await session.run('revision-snapshot-observed', { open: true, batches: [] });
  await session.run('revision-snapshot-observed', { open: true, batches: [active] });
  assert.deepEqual(calls.splice(0), []);

  await session.run('revision-snapshot-observed', { open: true, batches: [active, completed] });
  assert.deepEqual(calls.splice(0), ['stale-histories', 'invalidate-browse', 'notify-shared-views']);

  await session.run('revision-snapshot-observed', { open: true, batches: [completed] });
  assert.deepEqual(calls.splice(0), []);

  await session.run('revision-snapshot-observed', {
    open: true,
    batches: [{ ...completed, updatedAt: '2026-09-16T10:02:00Z' }],
  });
  assert.deepEqual(calls.splice(0), ['stale-histories', 'invalidate-browse', 'notify-shared-views']);

  await session.run('revision-snapshot-observed', { open: false, batches: [completed] });
  await session.run('revision-snapshot-observed', { open: true, batches: [completed] });
  assert.deepEqual(calls.splice(0), ['stale-histories', 'invalidate-browse', 'notify-shared-views']);
});
