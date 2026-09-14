import {
  DELETION_ID,
  EXTERNAL_ASSET_ID,
  IMAGE_ID,
  decodeImportHeader,
  parseImportTargetsQuery,
  sendImmutablePng
} from './gallery-api-contracts.mjs';

export const createGalleryLifecycleApiRouteHandler = (context) => {
  const {
    HttpError,
    decodeUploadFilename,
    exactRequestKeys,
    readJsonBody,
    requireEmptyBody,
    requireMethod,
    sendJson,
    serviceHttpError,
    validateReferenceUploadLength
  } = context;
  return async ({
    request, response, pathname, resource, projectId, services, withGalleryMutation
  }) => {
    if (resource === 'pool-config') {
      if (!services.galleryImagegenPoolConfigStore) {
        throw new HttpError(503, 'GALLERY_POOL_CONFIG_UNAVAILABLE', '图库任务并发配置尚未启用');
      }
      try {
        if (request.method === 'GET') {
          await requireEmptyBody(request);
          sendJson(response, 200, { ok: true, data: await services.galleryImagegenPoolConfigStore.get({ projectId }) });
          return true;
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
      return true;
    }

    if (resource === 'import-targets') {
      requireMethod(request, 'GET');
      await requireEmptyBody(request);
      if (!services.galleryImportService) {
        throw new HttpError(503, 'GALLERY_IMPORT_UNAVAILABLE', '图库导入服务尚未启用');
      }
      try {
        sendJson(response, 200, {
          ok: true,
          data: await services.galleryImportService.listImportTargets({
            projectId,
            ...parseImportTargetsQuery(request, pathname, HttpError)
          })
        });
      } catch (error) {
        throw serviceHttpError(error);
      }
      return true;
    }

    if (resource === 'imports') {
      requireMethod(request, 'PUT');
      if (!services.galleryImportService) {
        throw new HttpError(503, 'GALLERY_IMPORT_UNAVAILABLE', '图库导入服务尚未启用');
      }
      validateReferenceUploadLength(request);
      const mode = decodeImportHeader(request, 'x-ka-import-mode', HttpError, { required: true });
      try {
        sendJson(response, 201, {
          ok: true,
          data: await services.galleryImportService.importImage({
            projectId,
            filename: decodeUploadFilename(request),
            importId: decodeImportHeader(request, 'x-ka-import-id', HttpError, { required: true }),
            mode,
            targetAssetType: decodeImportHeader(request, 'x-ka-target-asset-type', HttpError),
            targetAssetId: decodeImportHeader(request, 'x-ka-target-asset-id', HttpError),
            stream: request
          })
        });
      } catch (error) {
        throw serviceHttpError(error);
      }
      return true;
    }

    if (resource === 'deletions') {
      requireMethod(request, 'POST');
      const input = exactRequestKeys(
        await readJsonBody(request),
        ['imageId', 'scope'],
        '图库删除请求'
      );
      try {
        sendJson(response, 200, {
          ok: true,
          data: await withGalleryMutation(() => services.galleryService.deleteImages({
            projectId, imageId: input.imageId, scope: input.scope
          }))
        });
      } catch (error) {
        throw serviceHttpError(error);
      }
      return true;
    }

    if (resource === 'trash') {
      requireMethod(request, 'GET');
      await requireEmptyBody(request);
      try {
        sendJson(response, 200, {
          ok: true,
          data: await withGalleryMutation(() => services.galleryService.listTrash({ projectId }))
        });
      } catch (error) {
        throw serviceHttpError(error);
      }
      return true;
    }

    const trashRestoreMatch = resource.match(new RegExp(`^trash\/(${DELETION_ID})\/restore$`, 'u'));
    if (trashRestoreMatch) {
      requireMethod(request, 'POST');
      await requireEmptyBody(request);
      try {
        sendJson(response, 200, {
          ok: true,
          data: await withGalleryMutation(() => services.galleryService.restoreTrash({
            projectId,
            deletionId: trashRestoreMatch[1]
          }))
        });
      } catch (error) {
        throw serviceHttpError(error);
      }
      return true;
    }

    const trashContentMatch = resource.match(
      new RegExp(`^trash\/(${DELETION_ID})\/(${IMAGE_ID})\/content$`, 'u')
    );
    if (trashContentMatch) {
      requireMethod(request, 'GET', 'HEAD');
      await requireEmptyBody(request);
      try {
        sendImmutablePng(request, response, await services.galleryService.readTrashImage({
          projectId,
          deletionId: trashContentMatch[1],
          imageId: trashContentMatch[2]
        }));
      } catch (error) {
        throw serviceHttpError(error);
      }
      return true;
    }

    const trashDeleteMatch = resource.match(new RegExp(`^trash\/(${DELETION_ID})$`, 'u'));
    if (trashDeleteMatch) {
      requireMethod(request, 'DELETE');
      await requireEmptyBody(request);
      try {
        sendJson(response, 200, {
          ok: true,
          data: await withGalleryMutation(() => services.galleryService.permanentlyDeleteTrash({
            projectId,
            deletionId: trashDeleteMatch[1]
          }))
        });
      } catch (error) {
        throw serviceHttpError(error);
      }
      return true;
    }

    const bindingMatch = resource.match(new RegExp(`^external-assets\/(${EXTERNAL_ASSET_ID})\/binding$`, 'u'));
    if (bindingMatch) {
      if (!services.galleryImportService) {
        throw new HttpError(503, 'GALLERY_IMPORT_UNAVAILABLE', '图库导入服务尚未启用');
      }
      try {
        if (request.method === 'DELETE') {
          await requireEmptyBody(request);
          sendJson(response, 200, {
            ok: true,
            data: await services.galleryImportService.unbindExternalAsset({
              projectId,
              externalAssetId: bindingMatch[1]
            })
          });
          return true;
        }
        requireMethod(request, 'PUT');
        const input = exactRequestKeys(
          await readJsonBody(request),
          ['targetAssetType', 'targetAssetId'],
          '图库外部资产绑定请求'
        );
        sendJson(response, 200, {
          ok: true,
          data: await services.galleryImportService.bindExternalAsset({
            projectId,
            externalAssetId: bindingMatch[1],
            targetAssetType: input.targetAssetType,
            targetAssetId: input.targetAssetId
          })
        });
      } catch (error) {
        throw serviceHttpError(error);
      }
      return true;
    }

    return false;
  };
};
