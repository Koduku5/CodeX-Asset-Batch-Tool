import * as React from 'react';

const surface = (kind, details = {}) => Object.freeze({ kind, ...details });
const browse = (organized = false, entityId = null) => Object.freeze({
  organized: Boolean(organized),
  entityId: organized ? entityId : null,
});
const TERMINAL_REVISION_STATUSES = new Set([
  'completed',
  'completed_with_failures',
  'cancelled',
]);

const terminalRevisionFingerprint = (batches) => batches
  .filter((batch) => TERMINAL_REVISION_STATUSES.has(batch.runtimeStatus))
  .map((batch) => `${batch.batchId}:${batch.updatedAt}`)
  .sort()
  .join('|');

export function createGalleryInteractionState(initialSurface = 'gallery') {
  return Object.freeze({
    browse: browse(),
    reviewMode: false,
    surface: surface(initialSurface === 'trash' ? 'trash' : 'browse'),
  });
}

export function createGalleryRefreshSession(readDependencies) {
  let previousTerminalRevisionFingerprint = null;
  return Object.freeze({
    run: async (reason, details = {}) => {
      const dependencies = readDependencies();
      const refreshSharedViews = () => Promise.all([
        dependencies.invalidateBrowse(),
        dependencies.notifySharedViews?.(),
      ]);
      const refreshProducedImages = () => {
        dependencies.markHistoriesStale();
        return refreshSharedViews();
      };
      const refreshGalleryStructure = () => {
        dependencies.invalidateDetails();
        return refreshSharedViews();
      };
      if (reason === 'manual') {
        dependencies.clearSelection();
        await dependencies.refreshBrowse();
        return;
      }
      if (reason === 'gallery-structure-changed') {
        await refreshGalleryStructure();
        return;
      }
      if (reason === 'images-produced') {
        await refreshProducedImages();
        return;
      }
      if (reason === 'current-image-changed') {
        await refreshSharedViews();
        return;
      }
      if (reason === 'revision-batch-created') {
        dependencies.clearSelection();
        await Promise.all([
          refreshProducedImages(),
          dependencies.refreshRevisionBatches(),
        ]);
        return;
      }
      if (reason === 'derivation-batch-created') {
        dependencies.refreshDerivationBatches();
        dependencies.clearSelection();
        await Promise.all([
          refreshProducedImages(),
          dependencies.refreshRevisionBatches(),
        ]);
        return;
      }
      if (reason === 'revision-snapshot-observed') {
        if (!details.open) {
          previousTerminalRevisionFingerprint = null;
          return;
        }
        const nextFingerprint = terminalRevisionFingerprint(details.batches ?? []);
        const previousFingerprint = previousTerminalRevisionFingerprint;
        previousTerminalRevisionFingerprint = nextFingerprint;
        if (previousFingerprint !== nextFingerprint
          && (previousFingerprint !== null || nextFingerprint.length > 0)) {
          await refreshProducedImages();
        }
        return;
      }
      if (reason === 'images-imported') {
        await refreshGalleryStructure();
        if (details.mode === 'external') {
          dependencies.showOnlyType('external');
          await Promise.all((details.assetIds ?? []).map(
            (assetId) => dependencies.ensureAsset(assetId),
          ));
          dependencies.selectImages(details.imageIds ?? []);
        }
        return;
      }
      if (reason === 'continue-imported-derivation') {
        const imageIds = details.imageIds ?? [];
        dependencies.showOnlyType('external');
        dependencies.selectImages(imageIds);
        dependencies.dispatchInteraction({
          type: 'wait-for-imported-selection',
          imageIds,
        });
        dependencies.notify('正在载入新导入的外部资产，随后打开衍生生成');
        return;
      }
      throw new Error(`未知的图库刷新原因：${String(reason)}`);
    },
  });
}

export function useGalleryRefreshSession(dependencies) {
  const dependenciesRef = React.useRef(dependencies);
  dependenciesRef.current = dependencies;
  const [session] = React.useState(() => createGalleryRefreshSession(
    () => dependenciesRef.current,
  ));
  return session;
}

export function reduceGalleryInteractionState(state, event) {
  if (!event) return state;
  if (event.type === 'reset') {
    return Object.freeze({
      browse: browse(state.browse.organized),
      reviewMode: false,
      surface: surface(event.initialSurface === 'trash' ? 'trash' : 'browse'),
    });
  }
  if (event.type === 'set-organized') {
    return Object.freeze({
      ...state,
      browse: browse(event.enabled),
    });
  }
  if (event.type === 'set-browse-entity') {
    if (!state.browse.organized) return state;
    const entityId = event.entityId ?? null;
    if (state.browse.entityId === entityId) return state;
    return Object.freeze({
      ...state,
      browse: browse(true, entityId),
    });
  }
  if (event.type === 'reset-browse-entity') {
    if (state.browse.entityId === null) return state;
    return Object.freeze({
      ...state,
      browse: browse(state.browse.organized),
    });
  }
  if (event.type === 'set-review-mode') {
    return Object.freeze({
      ...state,
      reviewMode: Boolean(event.enabled),
      surface: event.enabled ? surface('browse') : state.surface,
    });
  }
  if (event.type === 'close-surface') {
    return Object.freeze({ ...state, surface: surface('browse') });
  }
  if (event.type === 'open-lightbox') {
    return Object.freeze({
      ...state,
      surface: surface('lightbox', {
        assetId: event.assetId,
        initialImageId: event.imageId ?? null,
      }),
    });
  }
  if (event.type === 'open-revision') {
    return Object.freeze({ ...state, surface: surface('revision', { target: event.target ?? null }) });
  }
  if (event.type === 'open-derivation') {
    return Object.freeze({ ...state, surface: surface('derivation', { target: event.target ?? null }) });
  }
  if (event.type === 'open-import') {
    return Object.freeze({ ...state, surface: surface('import', { boundAsset: event.boundAsset ?? null }) });
  }
  if (event.type === 'open-trash') {
    return Object.freeze({ ...state, surface: surface('trash') });
  }
  if (event.type === 'open-binding') {
    return Object.freeze({ ...state, surface: surface('binding', { request: event.request }) });
  }
  if (event.type === 'wait-for-imported-selection') {
    return Object.freeze({
      ...state,
      surface: surface('waiting-for-imported-selection', {
        imageIds: Object.freeze([...event.imageIds]),
      }),
    });
  }
  if (event.type === 'selected-images-available'
    && state.surface.kind === 'waiting-for-imported-selection'
    && state.surface.imageIds.some((imageId) => event.imageIds.includes(imageId))) {
    return Object.freeze({ ...state, surface: surface('derivation', { target: null }) });
  }
  return state;
}
