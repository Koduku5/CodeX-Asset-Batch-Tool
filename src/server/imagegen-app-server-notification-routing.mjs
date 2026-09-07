import {
  ImagegenAppServerAttemptError,
  isRecord
} from './imagegen-app-server-attempt-contract.mjs';

export const imagegenNotificationTurnIdentity = (notification) => {
  const params = notification.params;
  const topLevel = typeof params.turnId === 'string' ? params.turnId : null;
  const embedded = isRecord(params.turn) && typeof params.turn.id === 'string'
    ? params.turn.id
    : null;
  if (topLevel !== null && embedded !== null && topLevel !== embedded) {
    throw new ImagegenAppServerAttemptError(
      'CODEX_IMAGEGEN_EVIDENCE_IDENTITY_CONFLICT',
      'notification top-level turnId conflicts with embedded turn.id'
    );
  }
  return topLevel ?? embedded;
};

export const isImagegenRelatedNotification = (notification, itemId) => {
  if (!isRecord(notification) || !isRecord(notification.params)) return true;
  const method = typeof notification.method === 'string' ? notification.method : '';
  const item = isRecord(notification.params.item) ? notification.params.item : null;
  const type = typeof item?.type === 'string' ? item.type : '';
  const candidateItemId = typeof item?.id === 'string' ? item.id : null;
  const routedItemId = typeof notification.params.itemId === 'string'
    ? notification.params.itemId
    : candidateItemId;
  return /image[_-]?generation/iu.test(method)
    || type === 'imageGeneration'
    || type === 'image_generation_call'
    || (itemId !== null && routedItemId === itemId);
};
