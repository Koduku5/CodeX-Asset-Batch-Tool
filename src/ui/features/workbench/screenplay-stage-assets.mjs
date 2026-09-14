// Read-only stage display follows each saved lane, not the slowest shared episode.
export function projectScreenplayStageAssets(status) {
  const lanes = Array.isArray(status?.categoryProgress) ? status.categoryProgress : [];
  const directories = lanes.length ? lanes.map(lane => lane.directory).filter(Boolean)
    : status?.assetDirectory ? [status.assetDirectory] : [];
  return { visuals: directories.flatMap(directory => directory.visuals ?? []),
    entities: directories.flatMap(directory => directory.entities ?? []),
    reviewCases: directories.flatMap(directory => directory.reviewCases ?? []) };
}
