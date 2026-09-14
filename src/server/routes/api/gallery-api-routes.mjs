import {
  GALLERY_PATH, IMAGE_GROUP_ID, IMAGE_ID, REVISION_BATCH_ID,
  galleryInteractionId, parseBrowseQuery, parseListQuery, parseVersionPageQuery,
  requireGalleryRequestId, sendImmutableImage, sendImmutablePng
} from './gallery-api-contracts.mjs';
import { createGalleryLifecycleApiRouteHandler } from './gallery-lifecycle-api-routes.mjs';
export { isGalleryApiPath } from './gallery-api-contracts.mjs';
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
  const handleLifecycleRoute = createGalleryLifecycleApiRouteHandler(context);
  return async (request, response, pathname, services) => {
    const match = pathname.match(GALLERY_PATH);
    if (!match) throw new HttpError(404, 'NOT_FOUND', '未知 API 端点');
    if (!services.galleryService) {
      throw new HttpError(503, 'GALLERY_UNAVAILABLE', '项目图库服务尚未启用');
    }
    const [, projectId, resource = ''] = match;
    const withGalleryMutation = (operation) => (
      typeof services.projectExecutionCoordinator?.withGalleryMutationAdmission === 'function'
        ? services.projectExecutionCoordinator.withGalleryMutationAdmission(projectId, operation)
        : operation()
    );

    if (resource === 'browse') {
      requireMethod(request, 'GET');
      await requireEmptyBody(request);
      const interactionId = galleryInteractionId(request, HttpError);
      try {
        const result = await services.galleryService.listBrowseWithTrace({
          projectId,
          interactionId,
          ...parseBrowseQuery(request, pathname, HttpError)
        });
        sendJson(response, 200, { ok: true, data: result.page }, result.headers);
      } catch (error) { throw serviceHttpError(error); }
      return;
    }

    if (resource === 'browse/maintenance') {
      requireMethod(request, 'GET');
      await requireEmptyBody(request);
      try {
        sendJson(response, 200, {
          ok: true,
          data: await services.galleryService.getBrowseMaintenanceStatus({ projectId })
        });
      } catch (error) { throw serviceHttpError(error); }
      return;
    }

    if (resource === 'browse/rebuild') {
      requireMethod(request, 'POST');
      await requireEmptyBody(request);
      const interactionId = galleryInteractionId(request, HttpError);
      try {
        const data = await withGalleryMutation(() => (
          services.galleryService.rebuildBrowseProjection({ projectId, interactionId })
        ));
        sendJson(response, 200, { ok: true, data }, {
          'x-ka-gallery-interaction-id': interactionId
        });
      } catch (error) { throw serviceHttpError(error); }
      return;
    }

    if (resource === 'revision-history') {
      requireMethod(request, 'GET');
      await requireEmptyBody(request);
      try {
        sendJson(response, 200, { ok: true, data: await services.galleryService.listRevisionHistory({
          projectId, ...parseListQuery(request, pathname, HttpError)
        }) });
      } catch (error) { throw serviceHttpError(error); }
      return;
    }

    if (resource === 'styles') {
      requireMethod(request, 'GET');
      await requireEmptyBody(request);
      try {
        const catalog = await services.galleryService.listStyles({ projectId });
        sendJson(response, 200, { ok: true, data: { ...catalog, styles: catalog.styles.map((style) => ({
          galleryStyleId: style.galleryStyleId, entityId: style.entityId, entity: style.entity,
          name: style.name, description: style.description, assetType: style.assetType,
          assetId: style.assetId, imageAssetId: style.imageAssetId, currentImageId: style.currentImageId,
          creationSource: style.creationSource, firstFormalBinding: style.firstFormalBinding,
          sourceReference: style.sourceReference,
          currentImageSource: style.images.find((image) => image.imageId === style.currentImageId)?.crossSeasonSource ?? null,
          ...(style.coverImageId === undefined ? {} : { coverImageId: style.coverImageId })
        })) } });
      } catch (error) { throw serviceHttpError(error); }
      return;
    }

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

    if (await handleLifecycleRoute({
      request,
      response,
      pathname,
      resource,
      projectId,
      services,
      withGalleryMutation
    })) return;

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
        ['imageIds', 'instruction', 'mode', 'referenceIds', 'requestId'],
        '图库返修请求'
      );
      try {
        sendJson(response, 202, {
          ok: true,
          data: await services.galleryRevisionService.createBatch({
            projectId,
            imageIds: input.imageIds,
            instruction: input.instruction,
            requestId: requireGalleryRequestId(input.requestId, HttpError),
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
      requireMethod(request, 'GET', 'HEAD');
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
            data: await services.galleryRevisionService.listDerivationPresets({ projectId })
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
        ['imageIds', 'presetId', 'requestId', 'instruction', 'parameters', 'target'],
        '图库衍生请求'
      );
      try {
        sendJson(response, 202, {
          ok: true,
          data: await services.galleryRevisionService.createDerivation({
            projectId,
            imageIds: input.imageIds,
            presetId: input.presetId,
            ...(input.instruction === undefined ? {} : { instruction: input.instruction }),
            ...(input.parameters === undefined ? {} : { parameters: input.parameters }),
            ...(input.target === undefined ? {} : { target: input.target }),
            requestId: requireGalleryRequestId(input.requestId, HttpError)
          })
        });
      } catch (error) {
        throw serviceHttpError(error);
      }
      return;
    }

    const demandControl = resource.match(/^derivation-batches\/(rev-batch-[a-f0-9]{32})\/(pause|resume|cancel|retry)$/u);
    if (resource === 'derivation-batches' || demandControl) {
      const service = services.galleryRevisionService;
      if (!service?.createDerivationBatch) throw new HttpError(503, 'GALLERY_REVISION_UNAVAILABLE', '衍生批次服务尚未启用');
      try {
        let data;
        if (demandControl) {
          requireMethod(request, 'POST');
          await requireEmptyBody(request);
          data = await service.controlDerivationBatch({ projectId, batchId: demandControl[1], action: demandControl[2] });
        } else if (request.method === 'GET') {
          await requireEmptyBody(request);
          data = await service.listDerivationBatches({ projectId });
        } else {
          requireMethod(request, 'POST');
          const input = exactRequestKeys(await readJsonBody(request, MAX_BATCH_BODY_BYTES),
            ['items', 'requestId', 'instruction', 'parameters', 'presetId'], '衍生批次需求');
          data = await service.createDerivationBatch({ ...input, projectId,
            requestId: requireGalleryRequestId(input.requestId, HttpError) });
        }
        sendJson(response, request.method === 'POST' && !demandControl ? 202 : 200, { ok: true, data });
      } catch (error) { throw serviceHttpError(error); }
      return;
    }

    const assetGroupsMatch = resource.match(/^assets\/([^/]{1,128})\/groups$/u);
    if (assetGroupsMatch) {
      requireMethod(request, 'GET');
      await requireEmptyBody(request);
      try {
        sendJson(response, 200, {
          ok: true,
          data: await services.galleryService.listImageGroups({
            projectId,
            assetId: assetGroupsMatch[1]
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

    const derivedGroupRevisionMatch = resource.match(
      new RegExp(`^groups\/(${IMAGE_GROUP_ID})\/revisions$`, 'u')
    );
    if (derivedGroupRevisionMatch) {
      requireMethod(request, 'POST');
      if (!services.galleryRevisionService) {
        throw new HttpError(503, 'GALLERY_REVISION_UNAVAILABLE', '图库返修服务尚未启用');
      }
      const input = exactRequestKeys(
        await readJsonBody(request, MAX_BATCH_BODY_BYTES),
        ['imageId', 'instruction', 'requestId'],
        '衍生图组返修请求'
      );
      try {
        sendJson(response, 202, {
          ok: true,
          data: await services.galleryRevisionService.createDerivedGroupRevision({
            projectId,
            groupId: derivedGroupRevisionMatch[1],
            imageId: input.imageId,
            instruction: input.instruction,
            requestId: requireGalleryRequestId(input.requestId, HttpError)
          })
        });
      } catch (error) {
        throw serviceHttpError(error);
      }
      return;
    }

    const imageGroupCurrentMatch = resource.match(
      new RegExp(`^groups\/(${IMAGE_GROUP_ID})\/current$`, 'u')
    );
    if (imageGroupCurrentMatch) {
      requireMethod(request, 'GET');
      await requireEmptyBody(request);
      try {
        sendJson(response, 200, {
          ok: true,
          data: await services.galleryService.getImageGroupCurrentVersion({
            projectId,
            groupId: imageGroupCurrentMatch[1]
          })
        });
      } catch (error) {
        throw serviceHttpError(error);
      }
      return;
    }

    const imageGroupHistoryMatch = resource.match(
      new RegExp(`^groups\/(${IMAGE_GROUP_ID})\/history$`, 'u')
    );
    if (imageGroupHistoryMatch) {
      requireMethod(request, 'GET');
      await requireEmptyBody(request);
      try {
        sendJson(response, 200, {
          ok: true,
          data: await services.galleryService.listImageGroupHistory({
            projectId,
            groupId: imageGroupHistoryMatch[1],
            ...parseVersionPageQuery(request, pathname, HttpError)
          })
        });
      } catch (error) {
        throw serviceHttpError(error);
      }
      return;
    }

    const imageGroupMatch = resource.match(new RegExp(`^groups\/(${IMAGE_GROUP_ID})$`, 'u'));
    if (imageGroupMatch) {
      requireMethod(request, 'GET');
      await requireEmptyBody(request);
      try {
        sendJson(response, 200, {
          ok: true,
          data: await services.galleryService.getImageGroup({
            projectId,
            groupId: imageGroupMatch[1]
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

    const previewMatch = resource.match(new RegExp(`^(${IMAGE_ID})/preview$`, 'u'));
    if (previewMatch) {
      requireMethod(request, 'GET', 'HEAD');
      await requireEmptyBody(request);
      let image;
      try {
        image = await services.galleryService.readPreview({
          projectId,
          imageId: previewMatch[1]
        });
      } catch (error) {
        throw serviceHttpError(error);
      }
      sendImmutableImage(request, response, image, 'image/webp');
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
      const input = exactRequestKeys(
        await readJsonBody(request, MAX_BATCH_BODY_BYTES),
        ['requestId'],
        '设置当前主图请求'
      );
      try {
        sendJson(response, 200, {
          ok: true,
          data: await withGalleryMutation(() => services.galleryService.setCurrent({
            projectId,
            imageId: currentMatch[1],
            operationId: requireGalleryRequestId(input.requestId, HttpError)
          }))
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
