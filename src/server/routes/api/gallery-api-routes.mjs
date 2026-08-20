const GALLERY_PATH = /^\/api\/projects\/([^/]+)\/gallery(?:\/(.*))?$/u;
const IMAGE_ID = 'img-[a-f0-9]{64}';
const REVISION_BATCH_ID = 'rev-batch-[a-f0-9]{32}';

export const isGalleryApiPath = (pathname) => GALLERY_PATH.test(pathname);

const parseListQuery = (request, pathname, HttpError) => {
  const url = new URL(String(request.url || pathname), 'http://127.0.0.1');
  const allowed = new Set(['limit', 'offset', 'query', 'types', 'refresh', 'generation']);
  for (const key of url.searchParams.keys()) {
    if (!allowed.has(key)) {
      throw new HttpError(400, 'INVALID_GALLERY_QUERY', `未知图库查询参数：${key}`);
    }
  }
  const single = (key) => {
    const values = url.searchParams.getAll(key);
    if (values.length > 1) {
      throw new HttpError(400, 'INVALID_GALLERY_QUERY', `图库查询参数 ${key} 不得重复`);
    }
    return values[0];
  };
  const limit = single('limit');
  const offset = single('offset');
  const query = single('query');
  const typesValue = single('types');
  const refreshValue = single('refresh');
  const generation = single('generation');
  if (refreshValue !== undefined && !['0', '1'].includes(refreshValue)) {
    throw new HttpError(400, 'INVALID_GALLERY_QUERY', '图库 refresh 参数无效');
  }
  if (generation !== undefined && !/^[a-f0-9]{64}$/u.test(generation)) {
    throw new HttpError(400, 'INVALID_GALLERY_QUERY', '图库资产 generation 无效');
  }
  return {
    ...(limit !== undefined ? { limit } : {}),
    ...(offset !== undefined ? { offset } : {}),
    ...(query !== undefined ? { query } : {}),
    ...(typesValue !== undefined ? { types: typesValue ? typesValue.split(',') : [] } : {}),
    ...(refreshValue !== undefined ? { refresh: refreshValue === '1' } : {}),
    ...(generation !== undefined ? { expectedGeneration: generation } : {})
  };
};

const sendImmutablePng = (request, response, image) => {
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
};

const parseVersionPageQuery = (request, pathname, HttpError) => {
  const url = new URL(String(request.url || pathname), 'http://127.0.0.1');
  for (const key of url.searchParams.keys()) {
    if (!['limit', 'offset', 'generation'].includes(key) || url.searchParams.getAll(key).length > 1) {
      throw new HttpError(400, 'INVALID_GALLERY_QUERY', '图库版本分页参数无效');
    }
  }
  const generation = url.searchParams.get('generation');
  if (generation !== null && !/^[a-f0-9]{64}$/u.test(generation)) {
    throw new HttpError(400, 'INVALID_GALLERY_QUERY', '图库版本 generation 无效');
  }
  return {
    ...(url.searchParams.has('limit') ? { limit: url.searchParams.get('limit') } : {}),
    ...(url.searchParams.has('offset') ? { offset: url.searchParams.get('offset') } : {}),
    ...(generation !== null ? { expectedGeneration: generation } : {})
  };
};

export const createGalleryApiRouteHandler = (context) => {
  const {
    HttpError,
    MAX_BATCH_BODY_BYTES,
    decodeUploadFilename,
    exactRequestKeys,
    readJsonBody,
    requireEmptyBody,
    requireMethod,
    sendJson,
    serviceHttpError,
    validateReferenceUploadLength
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
          data: await services.galleryService.list({
            projectId,
            ...parseListQuery(request, pathname, HttpError)
          })
        });
      } catch (error) {
        throw serviceHttpError(error);
      }
      return;
    }

    if (resource === 'pool-config') {
      if (!services.galleryImagegenPoolConfigStore) {
        throw new HttpError(503, 'GALLERY_POOL_CONFIG_UNAVAILABLE', '图库任务并发配置尚未启用');
      }
      try {
        if (request.method === 'GET') {
          await requireEmptyBody(request);
          sendJson(response, 200, { ok: true, data: await services.galleryImagegenPoolConfigStore.get({ projectId }) });
          return;
        }
        requireMethod(request, 'PUT');
        const input = exactRequestKeys(await readJsonBody(request), ['concurrency'], '图库任务并发配置');
        sendJson(response, 200, {
          ok: true,
          data: await services.galleryImagegenPoolConfigStore.update({
            projectId,
            concurrency: input.concurrency
          })
        });
      } catch (error) {
        throw serviceHttpError(error);
      }
      return;
    }

    if (resource === 'revisions') {
      if (!services.galleryRevisionService) {
        throw new HttpError(503, 'GALLERY_REVISION_UNAVAILABLE', '图库返修服务尚未启用');
      }
      if (request.method === 'GET') {
        await requireEmptyBody(request);
        try {
          sendJson(response, 200, {
            ok: true,
            data: await services.galleryRevisionService.listBatchStatuses({ projectId })
          });
        } catch (error) {
          throw serviceHttpError(error);
        }
        return;
      }
      requireMethod(request, 'POST');
      const input = exactRequestKeys(
        await readJsonBody(request, MAX_BATCH_BODY_BYTES),
        ['imageIds', 'instruction', 'mode', 'referenceIds'],
        '图库返修请求'
      );
      try {
        sendJson(response, 202, {
          ok: true,
          data: await services.galleryRevisionService.createBatch({
            projectId,
            imageIds: input.imageIds,
            instruction: input.instruction,
            ...(input.mode === undefined ? {} : {
              mode: input.mode,
              referenceIds: input.referenceIds
            })
          })
        });
      } catch (error) {
        throw serviceHttpError(error);
      }
      return;
    }

    if (resource === 'revision-references') {
      requireMethod(request, 'PUT');
      if (!services.galleryRevisionReferenceStore) {
        throw new HttpError(503, 'GALLERY_REVISION_REFERENCE_UNAVAILABLE', '图库返修参考图服务尚未启用');
      }
      validateReferenceUploadLength(request);
      try {
        sendJson(response, 201, {
          ok: true,
          data: await services.galleryRevisionReferenceStore.importImage({
            projectId,
            filename: decodeUploadFilename(request),
            stream: request
          })
        });
      } catch (error) {
        throw serviceHttpError(error);
      }
      return;
    }

    const revisionReferenceContentMatch = resource.match(new RegExp(`^revision-references\/(${IMAGE_ID})\/content$`, 'u'));
    if (revisionReferenceContentMatch) {
      requireMethod(request, 'GET');
      await requireEmptyBody(request);
      if (!services.galleryRevisionReferenceStore) {
        throw new HttpError(503, 'GALLERY_REVISION_REFERENCE_UNAVAILABLE', '图库返修参考图服务尚未启用');
      }
      try {
        sendImmutablePng(request, response, await services.galleryRevisionReferenceStore.readImage({
          projectId,
          referenceId: revisionReferenceContentMatch[1]
        }));
      } catch (error) {
        throw serviceHttpError(error);
      }
      return;
    }

    if (resource === 'derivation-presets') {
      requireMethod(request, 'GET');
      await requireEmptyBody(request);
      if (!services.galleryRevisionService) {
        throw new HttpError(503, 'GALLERY_REVISION_UNAVAILABLE', '图库衍生服务尚未启用');
      }
      try {
        sendJson(response, 200, {
          ok: true,
          data: services.galleryRevisionService.listDerivationPresets({ projectId })
        });
      } catch (error) {
        throw serviceHttpError(error);
      }
      return;
    }

    if (resource === 'derivations') {
      requireMethod(request, 'POST');
      if (!services.galleryRevisionService) {
        throw new HttpError(503, 'GALLERY_REVISION_UNAVAILABLE', '图库衍生服务尚未启用');
      }
      const input = exactRequestKeys(
        await readJsonBody(request, MAX_BATCH_BODY_BYTES),
        ['imageIds', 'presetId'],
        '图库衍生请求'
      );
      try {
        sendJson(response, 202, {
          ok: true,
          data: await services.galleryRevisionService.createDerivation({
            projectId,
            imageIds: input.imageIds,
            presetId: input.presetId
          })
        });
      } catch (error) {
        throw serviceHttpError(error);
      }
      return;
    }

    const assetVersionsMatch = resource.match(/^assets\/([^/]{1,128})\/versions$/u);
    if (assetVersionsMatch) {
      requireMethod(request, 'GET');
      await requireEmptyBody(request);
      try {
        sendJson(response, 200, {
          ok: true,
          data: await services.galleryService.listVersions({
            projectId,
            assetId: assetVersionsMatch[1],
            ...parseVersionPageQuery(request, pathname, HttpError)
          })
        });
      } catch (error) {
        throw serviceHttpError(error);
      }
      return;
    }

    const revisionRedispatchMatch = resource.match(
      new RegExp(`^revisions\/(${REVISION_BATCH_ID})\/redispatch$`, 'u')
    );
    if (revisionRedispatchMatch) {
      requireMethod(request, 'POST');
      await requireEmptyBody(request);
      if (!services.galleryRevisionService) {
        throw new HttpError(503, 'GALLERY_REVISION_UNAVAILABLE', '图库返修服务尚未启用');
      }
      try {
        sendJson(response, 202, {
          ok: true,
          data: await services.galleryRevisionService.redispatchBatch({
            projectId,
            batchId: revisionRedispatchMatch[1]
          })
        });
      } catch (error) {
        throw serviceHttpError(error);
      }
      return;
    }

    const revisionRecoveryMatch = resource.match(
      new RegExp(`^revisions\/(${REVISION_BATCH_ID})\/recover$`, 'u')
    );
    if (revisionRecoveryMatch) {
      requireMethod(request, 'POST');
      await requireEmptyBody(request);
      if (!services.galleryRevisionService) {
        throw new HttpError(503, 'GALLERY_REVISION_UNAVAILABLE', '图库返修服务尚未启用');
      }
      try {
        sendJson(response, 202, {
          ok: true,
          data: await services.galleryRevisionService.recoverBatch({
            projectId,
            batchId: revisionRecoveryMatch[1]
          })
        });
      } catch (error) {
        throw serviceHttpError(error);
      }
      return;
    }

    const preparationRetryMatch = resource.match(
      new RegExp(`^revisions\/(${REVISION_BATCH_ID})\/preparation-retry$`, 'u')
    );
    if (preparationRetryMatch) {
      requireMethod(request, 'POST');
      await requireEmptyBody(request);
      if (!services.galleryRevisionService) {
        throw new HttpError(503, 'GALLERY_REVISION_UNAVAILABLE', '图库返修服务尚未启用');
      }
      try {
        sendJson(response, 202, {
          ok: true,
          data: await services.galleryRevisionService.retryPreparation({
            projectId,
            batchId: preparationRetryMatch[1]
          })
        });
      } catch (error) {
        throw serviceHttpError(error);
      }
      return;
    }

    const revisionStatusMatch = resource.match(new RegExp(`^revisions\/(${REVISION_BATCH_ID})$`, 'u'));
    if (revisionStatusMatch) {
      requireMethod(request, 'GET');
      await requireEmptyBody(request);
      if (!services.galleryRevisionService) {
        throw new HttpError(503, 'GALLERY_REVISION_UNAVAILABLE', '图库返修服务尚未启用');
      }
      try {
        sendJson(response, 200, {
          ok: true,
          data: await services.galleryRevisionService.getBatchStatus({
            projectId,
            batchId: revisionStatusMatch[1]
          })
        });
      } catch (error) {
        throw serviceHttpError(error);
      }
      return;
    }

    const thumbnailMatch = resource.match(new RegExp(`^(${IMAGE_ID})/thumbnail$`, 'u'));
    if (thumbnailMatch) {
      requireMethod(request, 'GET');
      await requireEmptyBody(request);
      let image;
      try {
        image = await services.galleryService.readThumbnail({
          projectId,
          imageId: thumbnailMatch[1]
        });
      } catch (error) {
        throw serviceHttpError(error);
      }
      sendImmutablePng(request, response, image);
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
      sendImmutablePng(request, response, image);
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
