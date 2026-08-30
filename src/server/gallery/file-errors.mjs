export const isGalleryFileMissing = (error) => [
  'ENOENT',
  'GALLERY_IMAGE_NOT_FOUND',
  'GALLERY_PATH_MISSING'
].includes(error?.code);
