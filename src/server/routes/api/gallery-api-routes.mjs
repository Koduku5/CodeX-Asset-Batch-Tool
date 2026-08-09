const GALLERY_PATH = /^\/api\/projects\/([^/]+)\/gallery(?:\/(.*))?$/u;
const IMAGE_ID = 'img-[a-f0-9]{64}';

export const isGalleryApiPath = (pathname) => GALLERY_PATH.test(pathname);

export const createGalleryApiRouteHandler = (context) => {
  const {
    HttpError,
    exactRequestKeys,
    readJsonBody,
    requireEmptyBody,
    requireMethod,
    sendJson,
    serviceHttpError
  } = context;

  return async (request, response, pathname, services) => {
    const match = pathname.match(GALLERY_PATH);
    if (!match) throw new HttpError(404, 'NOT_FOUND', '未知 API 端点');
    if (!services.galleryService) {
      throw new HttpError(503, 'GALLERY_UNAVAILABLE', '项目图库服务尚未启用');
    }
    const [, projectId, resource = ''] = match;

    if (!resource) {
      requireMethod(request, 'GET');
      await requireEmptyBody(request);
      try {
        sendJson(response, 200, {
          ok: true,
          data: await services.galleryService.list({ projectId })
        });
      } catch (error) {
        throw serviceHttpError(error);
      }
      return;
    }

    if (resource === 'revisions') {
      requireMethod(request, 'POST');
      if (!services.galleryRevisionService) {
        throw new HttpError(503, 'GALLERY_REVISION_UNAVAILABLE', '图库返修服务尚未启用');
      }
      const input = exactRequestKeys(
        await readJsonBody(request),
        ['imageIds', 'instruction'],
        '图库返修请求'
      );
      try {
        sendJson(response, 202, {
          ok: true,
          data: await services.galleryRevisionService.createBatch({
            projectId,
            imageIds: input.imageIds,
            instruction: input.instruction
          })
        });
      } catch (error) {
        throw serviceHttpError(error);
      }
      return;
    }

    const contentMatch = resource.match(new RegExp(`^(${IMAGE_ID})/content$`, 'u'));
    if (contentMatch) {
      requireMethod(request, 'GET');
      await requireEmptyBody(request);
      let image;
      try {
        image = await services.galleryService.readImage({
          projectId,
          imageId: contentMatch[1]
        });
      } catch (error) {
        throw serviceHttpError(error);
      }
      if (request.headers['if-none-match'] === image.etag) {
        response.writeHead(304, {
          etag: image.etag,
          'cache-control': 'private, max-age=31536000, immutable'
        });
        response.end();
        return;
      }
      response.writeHead(200, {
        'content-type': 'image/png',
        'content-length': image.bytes.length,
        'cache-control': 'private, max-age=31536000, immutable',
        etag: image.etag,
        ...(image.lastModified ? { 'last-modified': image.lastModified } : {}),
        'x-content-type-options': 'nosniff',
        'content-disposition': 'inline'
      });
      response.end(image.bytes);
      return;
    }

    const currentMatch = resource.match(new RegExp(`^(${IMAGE_ID})/current$`, 'u'));
    if (currentMatch) {
      requireMethod(request, 'POST');
      await requireEmptyBody(request);
      try {
        sendJson(response, 200, {
          ok: true,
          data: await services.galleryService.setCurrent({
            projectId,
            imageId: currentMatch[1]
          })
        });
      } catch (error) {
        throw serviceHttpError(error);
      }
      return;
    }

    const detailMatch = resource.match(new RegExp(`^(${IMAGE_ID})$`, 'u'));
    if (detailMatch) {
      requireMethod(request, 'GET');
      await requireEmptyBody(request);
      try {
        sendJson(response, 200, {
          ok: true,
          data: await services.galleryService.getImage({
            projectId,
            imageId: detailMatch[1]
          })
        });
      } catch (error) {
        throw serviceHttpError(error);
      }
      return;
    }

    throw new HttpError(404, 'NOT_FOUND', '未知 API 端点');
  };
};

