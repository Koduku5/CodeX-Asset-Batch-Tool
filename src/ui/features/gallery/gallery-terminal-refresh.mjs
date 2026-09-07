const TERMINAL_REVISION_STATUSES = new Set([
  'completed',
  'completed_with_failures',
  'cancelled'
]);

export const galleryTerminalRevisionFingerprint = (batches) => batches
  .filter((batch) => TERMINAL_REVISION_STATUSES.has(batch.runtimeStatus))
  .map((batch) => `${batch.batchId}:${batch.updatedAt}`)
  .sort()
  .join('|');

export const shouldRefreshGalleryForRevisionSnapshot = ({
  previousFingerprint,
  nextFingerprint
}) => previousFingerprint !== nextFingerprint
  && (previousFingerprint !== null || nextFingerprint.length > 0);
