import { sameFileIdentity } from './publication-identity.mjs';

const missingCodes = new Set([
  'ENOENT', 'GALLERY_IMAGE_NOT_FOUND', 'GALLERY_PATH_MISSING'
]);
const unownedCodes = new Set([
  'GALLERY_IMAGE_CHANGED', 'INVALID_GALLERY_IMAGE', 'GALLERY_DELETE_OUTPUT_CONFLICT'
]);

export const createTrashDeliveryInspector = ({ captureOwnedPng }) => {
  const captureDurableOwnership = async (context, path, snapshot, identity) => {
    if (!identity) return null;
    try {
      const captured = await captureOwnedPng(context, path, snapshot);
      return sameFileIdentity(captured.identity, identity) ? captured : null;
    } catch (error) {
      if (missingCodes.has(error?.code) || unownedCodes.has(error?.code)) return null;
      throw error;
    }
  };

  const classifyDelivery = async (context, path, snapshot, identity) => {
    try {
      const captured = await captureOwnedPng(context, path, snapshot);
      return identity && sameFileIdentity(captured.identity, identity)
        ? Object.freeze({ disposition: 'owned', identity: captured.identity })
        : Object.freeze({ disposition: 'unowned', identity: null });
    } catch (error) {
      if (missingCodes.has(error?.code)) {
        return Object.freeze({ disposition: 'missing', identity: null });
      }
      if (unownedCodes.has(error?.code)) {
        return Object.freeze({ disposition: 'unowned', identity: null });
      }
      throw error;
    }
  };

  return Object.freeze({ captureDurableOwnership, classifyDelivery });
};
