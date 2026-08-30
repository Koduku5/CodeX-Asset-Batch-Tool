import { GALLERY_REQUEST_ID_PATTERN } from '../../shared/gallery-batch-contract.mjs';

export const createGalleryRequestId = () => {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const requestId = [...bytes]
    .map((value) => value.toString(16).padStart(2, '0'))
    .join('');
  if (!GALLERY_REQUEST_ID_PATTERN.test(requestId)) {
    throw new TypeError('gallery request id generation failed');
  }
  return requestId;
};
