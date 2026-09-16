const surface = (kind, details = {}) => Object.freeze({ kind, ...details });

export function createGalleryInteractionState(initialSurface = 'gallery') {
  return Object.freeze({
    reviewMode: false,
    surface: surface(initialSurface === 'trash' ? 'trash' : 'browse'),
  });
}

export function createGalleryRefreshSession({
  clearSelection,
  invalidateDetails,
  markHistoriesStale,
  invalidateBrowse,
  refreshBrowse,
  notifySharedViews,
  refreshRevisionBatches,
  refreshDerivationBatches,
}) {
  const refreshSharedViews = () => Promise.all([
    invalidateBrowse(),
    notifySharedViews?.(),
  ]);
  const refreshProducedImages = () => {
    markHistoriesStale();
    return refreshSharedViews();
  };
  return Object.freeze({
    run: async (reason) => {
      if (reason === 'manual') {
        clearSelection();
        await refreshBrowse();
        return;
      }
      if (reason === 'gallery-structure-changed') {
        invalidateDetails();
        await refreshSharedViews();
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
        clearSelection();
        await Promise.all([
          refreshProducedImages(),
          refreshRevisionBatches(),
        ]);
        return;
      }
      if (reason === 'derivation-batch-created') {
        refreshDerivationBatches();
        clearSelection();
        await Promise.all([
          refreshProducedImages(),
          refreshRevisionBatches(),
        ]);
        return;
      }
      throw new Error(`未知的图库刷新原因：${String(reason)}`);
    },
  });
}

export function reduceGalleryInteractionState(state, event) {
  if (!event) return state;
  if (event.type === 'reset') {
    return createGalleryInteractionState(event.initialSurface);
  }
  if (event.type === 'set-review-mode') {
    return Object.freeze({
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
