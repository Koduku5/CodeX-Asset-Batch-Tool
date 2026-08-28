import {
  DELETION_ID, EXTERNAL_ASSET_ID, GALLERY_PATH, IMAGE_ID, REVISION_BATCH_ID,
  decodeImportHeader, parseImportTargetsQuery, parseListQuery, parseVersionPageQuery,
  requireGalleryRequestId, sendImmutablePng
} from './gallery-api-contracts.mjs';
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
      return;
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
      return;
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
      return;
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
      return;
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
      return;
    }

    const trashContentMatch = resource.match(
      new RegExp(`^trash\/(${DELETION_ID})\/(${IMAGE_ID})\/content$`, 'u')
    );
    if (trashContentMatch) {
      requireMethod(request, 'GET');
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
      return;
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
      return;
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
          return;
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
        ['imageIds', 'presetId', 'requestId'],
        '图库衍生请求'
      );
      try {
        sendJson(response, 202, {
          ok: true,
          data: await services.galleryRevisionService.createDerivation({
            projectId,
            imageIds: input.imageIds,
            presetId: input.presetId,
            requestId: requireGalleryRequestId(input.requestId, HttpError)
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
          data: await withGalleryMutation(() => services.galleryService.setCurrent({
            projectId,
            imageId: currentMatch[1]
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
