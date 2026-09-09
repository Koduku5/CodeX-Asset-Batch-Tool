const PIPELINE_PATH = /^\/api\/projects\/([^/]+)\/screenplay-pipeline(?:\/(start|schedule|pause|continue|retry-extraction|retry-merge|recover|review|review\/command|review\/undo|review\/seal|world-overview|production-notes|excel|finish))?$/u;

const deliveryUnavailable = (HttpError) => {
  throw new HttpError(503, 'SCREENPLAY_DELIVERY_UNAVAILABLE', '剧本资产 Excel 交付服务尚未启用');
};

const executePipelineCommand = async ({
  command, input, projectId, services, HttpError
}) => command === 'retry-extraction'
  ? services.screenplayPipelineSupervisor.retryExtraction({ projectId, ...input })
  : command === 'retry-merge'
  ? services.screenplayPipelineSupervisor.retryBlockedMerge({ projectId, ...input })
  : command === 'schedule'
  ? services.screenplayPipelineSupervisor.runScheduler({ projectId, operationId: input.operationId })
  : command === 'pause'
    ? services.screenplayPipelineSupervisor.pause({ projectId, operationId: input.operationId })
    : command === 'continue'
      ? services.screenplayPipelineSupervisor.continue({ projectId, operationId: input.operationId })
      : command === 'review/command'
        ? services.screenplayPipelineSupervisor.applyReviewCommand({ projectId, ...input })
        : command === 'review/undo'
          ? services.screenplayPipelineSupervisor.undoReview({ projectId, ...input })
          : command === 'review/seal'
            ? services.screenplayPipelineSupervisor.sealReview({ projectId, ...input })
            : command === 'world-overview'
              ? services.screenplayPipelineSupervisor.generateWorldOverview({
                  projectId, operationId: input.operationId
                })
              : services.screenplayPipelineDeliveryService
                ? command === 'production-notes'
                  ? services.screenplayPipelineDeliveryService.generateProductionNotes({
                      projectId, operationId: input.operationId
                    })
                  : command === 'excel'
                    ? services.screenplayPipelineDeliveryService.generateExcel({
                        projectId, operationId: input.operationId
                      })
                    : services.screenplayPipelineDeliveryService.finish({
                        projectId, operationId: input.operationId
                      })
                : deliveryUnavailable(HttpError);

export const handleScreenplayProjectApiRoute = async ({
  request,
  response,
  pathname,
  services,
  context
}) => {
  const {
    HttpError, decodeUploadFilename, exactRequestKeys, readBinaryBody, readJsonBody,
    requireEmptyBody, requireMethod, sendJson, serviceHttpError, validateUploadLength
  } = context;
  if (pathname === '/api/projects/from-screenplay') {
    if (!services.screenplayPipelineSupervisor) {
      throw new HttpError(503, 'SCREENPLAY_PIPELINE_UNAVAILABLE', '剧本资产流水线尚未启用');
    }
    requireMethod(request, 'POST');
    validateUploadLength(request);
    const encodedDisplayName = request.headers?.['x-ka-display-name'];
    if (typeof encodedDisplayName !== 'string' || !encodedDisplayName
      || encodedDisplayName.length > 1024) {
      throw new HttpError(400, 'INVALID_DISPLAY_NAME', '缺少有效的项目名称');
    }
    let displayName;
    try {
      displayName = decodeURIComponent(encodedDisplayName);
    } catch {
      throw new HttpError(400, 'INVALID_DISPLAY_NAME', '项目名称编码无效');
    }
    await services.ensureReady();
    let created;
    try {
      created = await services.screenplayPipelineSupervisor.createProject({
        displayName,
        screenplay: {
          filename: decodeUploadFilename(request),
          buffer: await readBinaryBody(request, 200 * 1024 * 1024)
        }
      });
    } catch (error) {
      throw serviceHttpError(error);
    }
    sendJson(response, 201, {
      ok: true,
      data: {
        projectId: created.projectId,
        displayName: created.displayName,
        storageMode: 'isolated-project',
        availability: 'available'
      }
    });
    return true;
  }

  const match = pathname.match(PIPELINE_PATH);
  if (!match) return false;
  if (!services.screenplayPipelineSupervisor) {
    throw new HttpError(503, 'SCREENPLAY_PIPELINE_UNAVAILABLE', '剧本资产流水线尚未启用');
  }
  const [, projectId, command = 'status'] = match;
  await services.ensureReady();
  await services.projectIndex.resolveProject(projectId);
  let result;
  try {
    if (command === 'status') {
      requireMethod(request, 'GET', 'DELETE');
      if (request.method === 'GET') {
        await requireEmptyBody(request);
        result = await services.screenplayPipelineSupervisor.getStatus({ projectId });
      } else {
        const input = exactRequestKeys(
          await readJsonBody(request), ['operationId'], '取消剧本流水线请求'
        );
        result = await services.screenplayPipelineSupervisor.cancel({
          projectId, operationId: input.operationId
        });
      }
    } else if (['start', 'recover', 'review'].includes(command)) {
      requireMethod(request, 'POST');
      await requireEmptyBody(request);
      result = command === 'start'
        ? await services.screenplayPipelineSupervisor.start({ projectId })
        : command === 'recover'
          ? await services.screenplayPipelineSupervisor.recover({ projectId })
          : await services.screenplayPipelineSupervisor.startReview({ projectId });
    } else {
      requireMethod(request, 'POST');
      const keySets = {
        'retry-extraction': ['operationId'],
        'retry-merge': ['operationId', 'blockId', 'expectedAttemptHash'],
        schedule: ['operationId'], pause: ['operationId'], continue: ['operationId'],
        'review/command': ['sourceRevision', 'operationId', 'command'],
        'review/undo': ['sourceRevision', 'operationId'],
        'review/seal': ['sourceRevision', 'operationId'],
        'world-overview': ['operationId'], 'production-notes': ['operationId'],
        excel: ['operationId'], finish: ['operationId']
      };
      const input = exactRequestKeys(
        await readJsonBody(request), keySets[command], `剧本流水线 ${command} 请求`
      );
      result = await executePipelineCommand({ command, input, projectId, services, HttpError });
    }
  } catch (error) {
    throw serviceHttpError(error);
  }
  sendJson(response, ['start', 'schedule'].includes(command) ? 202 : 200, {
    ok: true,
    data: result
  });
  return true;
};
