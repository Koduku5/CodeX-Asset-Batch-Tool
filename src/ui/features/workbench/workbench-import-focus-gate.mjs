export const externalAssetWorkbookEntryIsEnabled = ({
  projectAvailable,
  snapshotAvailable,
  snapshotStale,
  screenplayState,
}) => (
  projectAvailable === true
  && snapshotAvailable === true
  && snapshotStale === false
  && screenplayState === 'empty'
);
