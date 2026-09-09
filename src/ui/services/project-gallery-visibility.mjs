// The production catalog also contains assets that have never had an image.
// Keep that catalog intact; only the project image browser narrows its display.
export const projectGalleryStyles = (styles, projectId, seriesEnabled) => styles.filter(style => (
  style.currentImageId || style.coverImageId || style.images?.length > 0
  || (seriesEnabled && style.creationSource?.projectId
    && style.creationSource.projectId !== projectId)
));
