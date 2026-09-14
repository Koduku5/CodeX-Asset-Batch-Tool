export const updateGallerySelection = (current, imageIds, checked) => {
  const next = new Set(current);
  for (const imageId of imageIds) {
    if (checked) next.add(imageId);
    else next.delete(imageId);
  }
  return next;
};

/**
 * @template T
 * @param {{
 *   items: readonly T[],
 *   checked: boolean,
 *   prepare: (item: T) => Promise<unknown>,
 *   imageId: (item: T) => string,
 *   commit: (imageIds: readonly string[], checked: boolean) => void
 * }} options
 */
export const prepareAndCommitGallerySelection = async ({
  items,
  checked,
  prepare,
  imageId,
  commit
}) => {
  await Promise.all(items.map(prepare));
  commit(items.map(imageId), checked);
};
