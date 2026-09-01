export const handleAssetTableQueueApiRoute = async ({
  request,
  response,
  pathname,
  services,
  context,
  withBatchConfigurationMutation
}) => {
  const match = pathname.match(/^\/api\/projects\/([^/]+)\/asset-table-queue$/u);
  if (!match) return false;
  const {
    HttpError, PipelineTaskRunnerError, decodeUploadFilename, requireMethod,
    sendJson, serviceHttpError, validateExternalAssetWorkbookUploadLength
  } = context;
  if (!services.assetTableQueueService) throw new HttpError(404, 'NOT_FOUND', '未知 API 端点');
  requireMethod(request, 'PUT');
  validateExternalAssetWorkbookUploadLength(request);
  const projectId = match[1];
  await services.ensureReady();
  await services.projectIndex.resolveProject(projectId);
  let result;
  try {
    result = await withBatchConfigurationMutation(projectId, () => (
      services.assetTableQueueService.buildFromWorkbook({
        projectId,
        filename: decodeUploadFilename(request),
        stream: request
      })
    ));
  } catch (error) {
    if (typeof PipelineTaskRunnerError === 'function' && error instanceof PipelineTaskRunnerError) {
      throw error;
    }
    throw serviceHttpError(error);
  }
  sendJson(response, 201, { ok: true, data: result });
  return true;
};
