export const updateGallerySelection = (current, imageIds, checked) => {
  const next = new Set(current);
  for (const imageId of imageIds) {
    if (checked) next.add(imageId);
    else next.delete(imageId);
  }
  return next;
};
