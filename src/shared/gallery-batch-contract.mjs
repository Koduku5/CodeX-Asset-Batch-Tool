export const MAX_GALLERY_IMAGE_BATCH_ITEMS = 10_000;

export const GALLERY_REQUEST_ID_PATTERN = /^[a-f0-9]{32}$/u;

export const GALLERY_LANES = Object.freeze([
  'gallery-revision',
  'gallery-derivation'
]);

export const GALLERY_RUNTIME_STATUSES = Object.freeze([
  'queued',
  'awaiting_capacity',
  'turn_starting',
  'worker_active',
  'recovering_output',
  'retry_wait',
  'environment_blocked',
  'integrity_blocked',
  'completed',
  'completed_with_failures',
  'cancelled'
]);

export const GALLERY_RECOVERY_OUTCOMES = Object.freeze([
  'recovered',
  'retry_wait',
  'integrity_blocked',
  'project_integrity_blocked',
  'no_trusted_image'
]);

export const GALLERY_SAFE_DRAIN_MESSAGE =
  '当前普通出图正在安全收尾，请在收尾完成后重试。';

export const galleryLaneForOperation = (operation) => (
  ['derivation', 'derivation_revision'].includes(operation)
    ? 'gallery-derivation'
    : 'gallery-revision'
);

export const isGalleryRequestId = (value) => (
  typeof value === 'string' && GALLERY_REQUEST_ID_PATTERN.test(value)
);
