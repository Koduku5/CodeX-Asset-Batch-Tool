import { assertProjectId } from './service-contracts.mjs';

export const createGalleryProjectionInvalidationOwner = ({
  refreshBrowseProjection,
  onFailure = async () => {}
}) => {
  if (typeof refreshBrowseProjection !== 'function' || typeof onFailure !== 'function') {
    throw new TypeError('gallery projection invalidation dependencies must be functions');
  }

  const commit = async ({ projectId, operation, projectionInput = () => ({}) }) => {
    const id = assertProjectId(projectId);
    if (typeof operation !== 'function' || typeof projectionInput !== 'function') {
      throw new TypeError('gallery mutation operation and projection input are required');
    }
    const result = await operation();
    try {
      await refreshBrowseProjection({ projectId: id, ...projectionInput(result) });
    } catch (error) {
      // The business mutation has already committed. Projection publication is
      // derived work and must never turn that durable success into a false
      // mutation failure; the explicit rebuild path repairs a missing or
      // damaged copy, while later healthy publications remain idempotent.
      try { await onFailure({ projectId: id, error }); } catch { /* Observation only. */ }
    }
    return result;
  };

  return Object.freeze({ commit });
};
