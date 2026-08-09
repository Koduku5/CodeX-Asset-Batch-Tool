export class GalleryServiceError extends Error {
  constructor(code, message, { status = 400, cause = null } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'GalleryServiceError';
    this.code = code;
    this.status = status;
  }
}

export const fail = (code, message, options) => {
  throw new GalleryServiceError(code, message, options);
};

export const wrapUnavailable = (error, message = '图库数据暂时不可用') => {
  if (error instanceof GalleryServiceError) throw error;
  fail('GALLERY_UNAVAILABLE', message, { status: 503, cause: error });
};

