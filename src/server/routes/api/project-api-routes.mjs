import {
  assertUpstreamPipelineActionEnabled,
  upstreamPipelineDisabledError
} from '../../pipeline-task/upstream-pipeline-gate.mjs';
import { handleAssetTableQueueApiRoute } from './asset-table-queue-api-route.mjs';
import { handleScreenplayProjectApiRoute } from './screenplay-project-api-routes.mjs';
import { SeriesAssetLibrary } from '../../series-assets.mjs';
import { handleAssetImportanceApiRoute } from './asset-importance-api-route.mjs';

export const isProjectApiPath = (pathname) => pathname.startsWith('/api/projects/');

export const createProjectApiRouteHandler = (context) => {
  const {
    HttpError,
    MAX_BATCH_BODY_BYTES,
    PendingAssetServiceError,
    PipelineTaskRunnerError,
    decodeUploadFilename,
    exactRequestKeys,
    readBinaryBody,
    readJsonBody,
    readProjectSnapshot,
    requireEmptyBody,
    requireMethod,
    sendJson,
    serviceHttpError,
    validateUploadLength,
    validateExternalAssetWorkbookUploadLength,
    validateReferenceUploadLength
  } = context;

  return async (request, response, pathname, services) => {
    if (await handleAssetImportanceApiRoute({ request, response, pathname, services, context })) return;
    if (await handleScreenplayProjectApiRoute({
      request, response, pathname, services, context
    })) return;
    const withProjectIdle = (projectId, operation, executionMetadata) => services.taskRunner?.withProjectIdle
      ? services.taskRunner.withProjectIdle(projectId, operation, executionMetadata)
      : operation();
    const withBatchConfigurationMutation = (projectId, operation) => {
      if (!services.taskRunner?.withBatchConfigurationMutation) {
        throw new HttpError(
          503,
          'PROJECT_EXECUTION_UNAVAILABLE',
          '项目批次配置协调器尚未启用'
        );
      }
      return services.taskRunner.withBatchConfigurationMutation(projectId, operation);
    };
    const seriesProductionMatch = pathname.match(/^\/api\/projects\/([^/]+)\/series-assets\/(production|review)$/u);
    if (seriesProductionMatch) {
      requireMethod(request, 'GET', 'PUT');
      await services.ensureReady();
      const [, projectId, resource] = seriesProductionMatch;
      if (!services.seriesProductionService) throw new HttpError(503, 'SERIES_UNAVAILABLE', '跨季生产服务未启用');
      try {
        const input = request.method === 'PUT' ? await readJsonBody(request) : null;
        const data = resource === 'review' ? await services.seriesProductionService.review(projectId, input)
          : await services.seriesProductionService.sync(projectId, input ? { acceptAssetId: input.assetId } : {});
        sendJson(response, 200, { ok: true, data });
      } catch (error) { throw serviceHttpError(error); }
      return;
    }
    const seriesImageMatch = pathname.match(/^\/api\/projects\/([^/]+)\/series-assets\/images\/(image-[a-f0-9]{64})\/content$/u);
    if (seriesImageMatch) {
      requireMethod(request, 'GET');
      await services.ensureReady();
      const project = await services.softwareWorkspace.getProject(seriesImageMatch[1]);
      if (!project.seriesAssets?.enabled) throw new HttpError(409, 'SERIES_DISABLED', '当前项目未开启跨季管理');
      let bytes;
      try { bytes = await new SeriesAssetLibrary(services.softwareWorkspace.workspaceRoot).readImage(project.seriesAssets.seriesId, seriesImageMatch[2]); }
      catch (error) { throw serviceHttpError(error); }
      response.writeHead(200, { 'content-type': 'image/png', 'content-length': bytes.length,
        'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
      response.end(bytes);
      return;
    }
    const seriesMatch = pathname.match(/^\/api\/projects\/([^/]+)\/series-assets(?:\/(catalog|usage|images))?$/u);
    if (seriesMatch) {
      const [, projectId, resource] = seriesMatch;
      if (!services.softwareWorkspace) throw new HttpError(503, 'WORKSPACE_UNAVAILABLE', '项目服务未启用');
      await services.ensureReady();
      const workspace = services.softwareWorkspace;
      let data;
      try {
        const project = await workspace.getProject(projectId);
        const library = new SeriesAssetLibrary(workspace.workspaceRoot);
        if (resource === 'catalog') {
          requireMethod(request, 'GET', 'POST');
          if (request.method === 'GET') data = await library.list();
          else {
            const input = exactRequestKeys(await readJsonBody(request), ['name'], '新建系列');
            data = await library.create(input.name);
          }
        } else if (resource === 'images') {
          requireMethod(request, 'POST', 'PUT');
          if (!project.seriesAssets?.enabled) throw new HttpError(409, 'SERIES_DISABLED', '当前项目未开启跨季管理');
          if (!services.referenceStore || !services.taskRunner?.withProjectIdle) throw new HttpError(503, 'PROJECT_EXECUTION_UNAVAILABLE', '图片或项目空闲协调器未启用');
          const input = exactRequestKeys(await readJsonBody(request), request.method === 'PUT'
            ? ['assetId', 'sealId', 'imageId', 'styleId'] : ['assetId', 'sealId', 'referenceId'], '登记系列图片');
          data = await withProjectIdle(projectId, async () => {
            const freshProject = await workspace.getProject(projectId);
            if (!freshProject.seriesAssets?.enabled || freshProject.seriesAssets.seriesId !== project.seriesAssets.seriesId) throw new HttpError(409, 'SERIES_SETTINGS_CHANGED', '跨季设置已改变，请刷新');
            if (request.method === 'PUT') return library.pinImage({ seriesId: project.seriesAssets.seriesId, projectId, ...input });
            const current = await library.read(project.seriesAssets.seriesId);
            const usage = current.seasons.find((season) => season.projectId === projectId && season.sealId === input.sealId)
              ?.assets.find((asset) => asset.assetId === input.assetId);
            if (!usage) throw new HttpError(404, 'SERIES_ASSET_NOT_FOUND', '本季尚未确认该视觉引用');
            const reference = await services.referenceStore.readImage({ projectId, referenceId: input.referenceId });
            const category = current.entities.find((entity) => entity.entityId === usage.entityId)?.category;
            const sheet = { characters: '角色', extras: '群演', creatures: '生物', scenes: '场景', props: '道具' }[category];
            if (reference.entry.sheetName !== sheet) throw new HttpError(409, 'SERIES_IMAGE_INVALID', '参考图类别与视觉资产不一致');
            return library.addImage({ seriesId: project.seriesAssets.seriesId, ...usage,
              sealId: input.sealId, projectId, bytes: reference.bytes, styleId: reference.entry.styleId });
          });
        } else if (resource === 'usage') {
          requireMethod(request, 'GET');
          data = [];
          if (project.seriesAssets?.enabled) {
            const current = await library.read(project.seriesAssets.seriesId);
            data = current.seasons.filter((season) => season.projectId === projectId).map((season) => ({ ...season,
              assets: season.assets.map((asset) => {
                const visual = current.visuals.find((item) => item.visualId === asset.visualId && item.version === asset.visualVersion);
                const entity = current.entities.find((item) => item.entityId === asset.entityId);
                return { ...asset, name: visual?.name, category: entity?.category, availableImages: visual?.images ?? [] };
              }) }));
          }
        } else {
          requireMethod(request, 'GET', 'PUT');
          if (request.method === 'GET') data = project.seriesAssets;
          else {
            if (!services.taskRunner?.withProjectIdle) throw new HttpError(503, 'PROJECT_EXECUTION_UNAVAILABLE', '项目空闲协调器未启用');
            const input = await readJsonBody(request);
            data = (await withProjectIdle(projectId, () => workspace.configureSeriesAssets(projectId, input))).seriesAssets;
          }
        }
      } catch (error) { throw serviceHttpError(error); }
      sendJson(response, 200, { ok: true, data });
      return;
    }
    if (await handleAssetTableQueueApiRoute({
      request, response, pathname, services, context, withBatchConfigurationMutation
    })) return;
    const externalAssetRegistrationMatch = pathname.match(/^\/api\/projects\/([^/]+)\/asset-queue-registration$/u);
    if (externalAssetRegistrationMatch) {
      if (!services.externalAssetRegistrationService) throw new HttpError(404, 'NOT_FOUND', '未知 API 端点');
      if (!services.taskRunner?.withExternalAssetRegistration) {
        throw new HttpError(503, 'PROJECT_EXECUTION_UNAVAILABLE', '项目执行协调器尚未启用');
      }
      if (!services.builtinGenerationMutationAdmissions?.withExternalAssetRegistration) {
        throw new HttpError(503, 'BUILTIN_GENERATION_SUPERVISOR_UNAVAILABLE', '普通出图安全协调器尚未启用');
      }
      requireMethod(request, 'PUT');
      validateExternalAssetWorkbookUploadLength(request);
      const projectId = externalAssetRegistrationMatch[1];
      await services.ensureReady();
      await services.projectIndex.resolveProject(projectId);
      let result;
      try {
        result = await services.builtinGenerationMutationAdmissions.withExternalAssetRegistration(
          projectId,
          () => services.externalAssetRegistrationService.registerWorkbook({
            projectId,
            filename: decodeUploadFilename(request),
            stream: request
          })
        );
      } catch (error) {
        if (typeof PipelineTaskRunnerError === 'function' && error instanceof PipelineTaskRunnerError) throw error;
        throw serviceHttpError(error);
      }
      sendJson(response, 201, { ok: true, data: result });
      return;
    }
    const referenceContentMatch = pathname.match(/^\/api\/projects\/([^/]+)\/references\/(ref-[a-f0-9]{64})\/content$/u);
    if (referenceContentMatch) {
      if (!services.referenceStore) throw new HttpError(404, 'NOT_FOUND', '未知 API 端点');
      requireMethod(request, 'GET');
      let result;
      try {
        result = await services.referenceStore.readImage({
          projectId: referenceContentMatch[1],
          referenceId: referenceContentMatch[2]
        });
      } catch (error) {
        if (typeof PipelineTaskRunnerError === 'function' && error instanceof PipelineTaskRunnerError) throw error;
        throw serviceHttpError(error);
      }
      response.writeHead(200, {
        'content-type': 'image/png',
        'content-length': result.bytes.length,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'content-disposition': 'inline'
      });
      response.end(result.bytes);
      return;
    }
    const referenceUploadMatch = pathname.match(/^\/api\/projects\/([^/]+)\/references\/(anime|cg|live-action)\/(角色|生物|群演|场景|道具)$/u);
    if (referenceUploadMatch) {
      if (!services.referenceStore) throw new HttpError(404, 'NOT_FOUND', '未知 API 端点');
      requireMethod(request, 'PUT');
      validateReferenceUploadLength(request);
      let imported;
      try {
        imported = await withProjectIdle(referenceUploadMatch[1], () => (
          services.referenceStore.importImage({
            projectId: referenceUploadMatch[1],
            styleId: referenceUploadMatch[2],
            sheetName: referenceUploadMatch[3],
            filename: decodeUploadFilename(request),
            stream: request
          })
        ));
      } catch (error) {
        if (typeof PipelineTaskRunnerError === 'function' && error instanceof PipelineTaskRunnerError) throw error;
        throw serviceHttpError(error);
      }
      sendJson(response, 201, { ok: true, data: imported });
      return;
    }
    const referenceItemMatch = pathname.match(/^\/api\/projects\/([^/]+)\/references\/(ref-[a-f0-9]{64})$/u);
    if (referenceItemMatch) {
      if (!services.referenceStore) throw new HttpError(404, 'NOT_FOUND', '未知 API 端点');
      requireMethod(request, 'DELETE');
      let removed;
      try {
        removed = await withProjectIdle(referenceItemMatch[1], () => (
          services.referenceStore.removeImage({
            projectId: referenceItemMatch[1],
            referenceId: referenceItemMatch[2]
          })
        ));
      } catch (error) {
        if (typeof PipelineTaskRunnerError === 'function' && error instanceof PipelineTaskRunnerError) throw error;
        throw serviceHttpError(error);
      }
      sendJson(response, 200, { ok: true, data: removed });
      return;
    }
    const referenceListMatch = pathname.match(/^\/api\/projects\/([^/]+)\/references$/u);
    if (referenceListMatch) {
      if (!services.referenceStore) throw new HttpError(404, 'NOT_FOUND', '未知 API 端点');
      requireMethod(request, 'GET');
      let entries;
      try {
        entries = await services.referenceStore.listImages({ projectId: referenceListMatch[1] });
      } catch (error) {
        throw serviceHttpError(error);
      }
      sendJson(response, 200, { ok: true, data: entries });
      return;
    }
    const pendingBuiltinBatchMatch = pathname.match(/^\/api\/projects\/([^/]+)\/builtin-batch\/pending$/u);
    if (pendingBuiltinBatchMatch) {
      if (!services.builtinBatchService) throw new HttpError(404, 'NOT_FOUND', '未知 API 端点');
      requireMethod(request, 'POST');
      const projectId = pendingBuiltinBatchMatch[1];
      let preset;
      try {
        const configuration = await readJsonBody(request, MAX_BATCH_BODY_BYTES);
        preset = await withBatchConfigurationMutation(projectId, () => (
          services.builtinBatchService.savePreset({
            projectId,
            configuration,
            activation: 'pending'
          })
        ));
      } catch (error) {
        if (typeof PipelineTaskRunnerError === 'function' && error instanceof PipelineTaskRunnerError) throw error;
        throw serviceHttpError(error);
      }
      sendJson(response, 200, { ok: true, data: preset });
      return;
    }
    const builtinBatchMatch = pathname.match(/^\/api\/projects\/([^/]+)\/builtin-batch$/u);
    if (builtinBatchMatch) {
      if (!services.builtinBatchService) throw new HttpError(404, 'NOT_FOUND', '未知 API 端点');
      const projectId = builtinBatchMatch[1];
      if (request.method === 'GET') {
        let preset;
        try {
          preset = await services.builtinBatchService.readPreset({ projectId });
        } catch (error) {
          throw serviceHttpError(error);
        }
        sendJson(response, 200, { ok: true, data: preset });
        return;
      }
      requireMethod(request, 'POST');
      let preset;
      try {
        const configuration = await readJsonBody(request, MAX_BATCH_BODY_BYTES);
        // The running ImageGen workers consume the immutable queue snapshot,
        // not this preset file. Allowing a new preset to be saved while those
        // workers drain is what lets one reclassification intent safely replace
        // the old queue without renderer-owned waiting.
        preset = await withBatchConfigurationMutation(
          projectId,
          () => services.builtinBatchService.savePreset({ projectId, configuration })
        );
      } catch (error) {
        if (typeof PipelineTaskRunnerError === 'function' && error instanceof PipelineTaskRunnerError) throw error;
        throw serviceHttpError(error);
      }
      sendJson(response, 200, { ok: true, data: preset });
      return;
    }
    const classificationCacheMatch = pathname.match(
      /^\/api\/projects\/([^/]+)\/builtin-batch\/classification-cache$/u
    );
    if (classificationCacheMatch) {
      if (!services.builtinBatchService) throw new HttpError(404, 'NOT_FOUND', '未知 API 端点');
      requireMethod(request, 'DELETE');
      const projectId = classificationCacheMatch[1];
      let result;
      try {
        await requireEmptyBody(request);
        result = await withProjectIdle(projectId, () => (
          services.builtinBatchService.invalidateClassificationCache({ projectId })
        ));
      } catch (error) {
        if (typeof PipelineTaskRunnerError === 'function' && error instanceof PipelineTaskRunnerError) throw error;
        throw serviceHttpError(error);
      }
      sendJson(response, 200, { ok: true, data: result });
      return;
    }
    const builtinBatchDraftMatch = pathname.match(/^\/api\/projects\/([^/]+)\/builtin-batch-draft\/(anime|cg|live-action)$/u);
    if (builtinBatchDraftMatch) {
      if (!services.builtinBatchService) throw new HttpError(404, 'NOT_FOUND', '未知 API 端点');
      const [, projectId, styleId] = builtinBatchDraftMatch;
      let draft;
      try {
        if (request.method === 'GET') {
          await requireEmptyBody(request);
          draft = await services.builtinBatchService.readDraft({ projectId, styleId });
        } else {
          requireMethod(request, 'PUT');
          draft = await services.builtinBatchService.saveDraft({
            projectId,
            draft: await readJsonBody(request, MAX_BATCH_BODY_BYTES)
          });
        }
      } catch (error) {
        throw serviceHttpError(error);
      }
      sendJson(response, 200, { ok: true, data: draft });
      return;
    }
    const stageTimingsMatch = pathname.match(/^\/api\/projects\/([^/]+)\/stage-timings$/u);
    if (stageTimingsMatch) {
      if (!services.stageTimingService) throw new HttpError(404, 'NOT_FOUND', '未知 API 端点');
      const projectId = stageTimingsMatch[1];
      requireMethod(request, 'GET', 'PUT');
      let result;
      try {
        if (request.method === 'GET') {
          await requireEmptyBody(request);
          result = await services.stageTimingService.read({ projectId });
        } else {
          const input = exactRequestKeys(
            await readJsonBody(request),
            ['stages'],
            '阶段用时请求'
          );
          result = await services.stageTimingService.save({ projectId, stages: input.stages });
        }
      } catch (error) {
        throw serviceHttpError(error);
      }
      sendJson(response, 200, { ok: true, data: result });
      return;
    }
    const imagegenHandoffMatch = pathname.match(/^\/api\/projects\/([^/]+)\/imagegen-handoff$/u);
    const builtinRunStartMatch = pathname.match(/^\/api\/projects\/([^/]+)\/builtin-generation\/run\/start$/u);
    if (builtinRunStartMatch) {
      if (!services.builtinGenerationSupervisor) throw new HttpError(404, 'NOT_FOUND', '未知 API 端点');
      requireMethod(request, 'POST');
      const input = exactRequestKeys(
        await readJsonBody(request),
        ['mode', 'expectedPresetConfirmedAt'],
        '启动内置出图任务请求'
      );
      try {
        const status = await services.builtinGenerationSupervisor.start({
          projectId: builtinRunStartMatch[1],
          mode: input.mode,
          expectedPresetConfirmedAt: input.expectedPresetConfirmedAt
        });
        sendJson(response, 202, { ok: true, data: status });
      } catch (error) {
        throw serviceHttpError(error);
      }
      return;
    }
    const builtinQuarantineActionMatch = pathname.match(
      /^\/api\/projects\/([^/]+)\/builtin-generation\/run\/quarantined-results\/(recheck|discard)$/u
    );
    if (builtinQuarantineActionMatch) {
      if (!services.builtinGenerationSupervisor) throw new HttpError(404, 'NOT_FOUND', '未知 API 端点');
      requireMethod(request, 'POST');
      const [, projectId, action] = builtinQuarantineActionMatch;
      const input = exactRequestKeys(
        await readJsonBody(request),
        action === 'recheck' ? ['claimId'] : ['claimId', 'requeue', 'confirmed'],
        action === 'recheck' ? '重新检查隔离结果请求' : '放弃隔离结果请求'
      );
      try {
        const status = action === 'recheck'
          ? await services.builtinGenerationSupervisor.recheckQuarantinedResult({
              projectId,
              claimId: input.claimId
            })
          : await services.builtinGenerationSupervisor.discardQuarantinedResult({
              projectId,
              claimId: input.claimId,
              requeue: input.requeue,
              confirmed: input.confirmed
            });
        sendJson(response, 200, { ok: true, data: status });
      } catch (error) {
        throw serviceHttpError(error);
      }
      return;
    }
    const builtinRunCommandMatch = pathname.match(
      /^\/api\/projects\/([^/]+)\/builtin-generation\/run\/(continue|pause|abandon-recovery|cancel-pending-rebuild)$/u
    );
    if (builtinRunCommandMatch) {
      if (!services.builtinGenerationSupervisor) throw new HttpError(404, 'NOT_FOUND', '未知 API 端点');
      requireMethod(request, 'POST');
      await requireEmptyBody(request);
      const [, projectId, command] = builtinRunCommandMatch;
      try {
        const status = command === 'continue'
          ? await services.builtinGenerationSupervisor.continueRun({ projectId })
          : command === 'abandon-recovery'
            ? await services.builtinGenerationSupervisor.abandonRecovery({ projectId })
            : command === 'cancel-pending-rebuild'
              ? await services.builtinGenerationSupervisor.cancelPendingRebuild({ projectId })
              : await services.builtinGenerationSupervisor.pause({ projectId });
        sendJson(response, 200, { ok: true, data: status });
      } catch (error) {
        throw serviceHttpError(error);
      }
      return;
    }
    const builtinRunMatch = pathname.match(/^\/api\/projects\/([^/]+)\/builtin-generation\/run$/u);
    if (builtinRunMatch) {
      if (!services.builtinGenerationSupervisor) throw new HttpError(404, 'NOT_FOUND', '未知 API 端点');
      const projectId = builtinRunMatch[1];
      requireMethod(request, 'GET', 'DELETE');
      await requireEmptyBody(request);
      try {
        const status = request.method === 'DELETE'
          ? await services.builtinGenerationSupervisor.cancel({ projectId })
          : await services.builtinGenerationSupervisor.getStatus({ projectId });
        sendJson(response, 200, { ok: true, data: status });
      } catch (error) {
        throw serviceHttpError(error);
      }
      return;
    }
    if (imagegenHandoffMatch) {
      if (!services.imagegenHandoffService) throw new HttpError(404, 'NOT_FOUND', '未知 API 端点');
      requireMethod(request, 'GET');
      let status;
      try {
        status = await services.imagegenHandoffService.getStatus({
          projectId: imagegenHandoffMatch[1]
        });
      } catch (error) {
        throw serviceHttpError(error);
      }
      sendJson(response, 200, { ok: true, data: status });
      return;
    }
    const projectControlMatch = pathname.match(/^\/api\/projects\/([^/]+)\/(screenplay|tasks)(?:\/([^/]+))?$/u);
    if (projectControlMatch) {
      const [, projectId, resource, resourceId] = projectControlMatch;
      if (resource === 'screenplay') {
        if (resourceId !== undefined) throw new HttpError(404, 'NOT_FOUND', '未知 API 端点');
        requireMethod(request, 'PUT');
        throw upstreamPipelineDisabledError(PipelineTaskRunnerError);
      }
      if (!services.softwareWorkspace || !services.taskRunner) {
        throw new HttpError(404, 'NOT_FOUND', '未知 API 端点');
      }
      await services.ensureReady();
      await services.projectIndex.resolveProject(projectId);
      if (resourceId === undefined) {
        requireMethod(request, 'GET', 'POST');
        if (request.method === 'GET') {
          await requireEmptyBody(request);
          sendJson(response, 200, {
            ok: true,
            data: { tasks: services.taskRunner.listTasks({ projectId }) }
          });
          return;
        }
        const input = exactRequestKeys(await readJsonBody(request), [
          'action', 'workbookEpisodeStart', 'workbookEpisodeEnd', 'workbookAssetTypes'
        ], '启动任务请求');
        assertUpstreamPipelineActionEnabled(input.action, PipelineTaskRunnerError);
        let task;
        let executionLease = null;
        try {
          if (!services.projectExecutionCoordinator) {
            throw new HttpError(503, 'PROJECT_EXECUTION_UNAVAILABLE', '项目执行协调器尚未启用');
          }
          executionLease = await services.projectExecutionCoordinator.acquirePipelineTask({
            projectId,
            action: input.action
          });
          task = services.taskRunner.startTask({
            projectId,
            action: input.action,
            workbookEpisodeStart: input.workbookEpisodeStart ?? null,
            workbookEpisodeEnd: input.workbookEpisodeEnd ?? null,
            workbookAssetTypes: input.workbookAssetTypes ?? []
          }, { executionLease });
        } catch (error) {
          if (executionLease) await services.projectExecutionCoordinator?.release(executionLease).catch(() => {});
          if (error instanceof PipelineTaskRunnerError) throw error;
          if (error instanceof HttpError) throw error;
          throw new HttpError(503, 'TASK_START_FAILED', '任务暂时无法启动');
        }
        sendJson(response, 202, { ok: true, data: task });
        return;
      }
      requireMethod(request, 'GET', 'DELETE');
      let task;
      try {
        task = services.taskRunner.getTask(resourceId);
      } catch (error) {
        if (error instanceof PipelineTaskRunnerError) throw error;
        throw new HttpError(503, 'TASK_STATUS_UNAVAILABLE', '任务状态暂时不可读取');
      }
      if (task.projectId !== projectId) {
        throw new HttpError(404, 'TASK_NOT_FOUND', '任务不存在');
      }
      if (request.method === 'DELETE') {
        await requireEmptyBody(request);
        task = await services.taskRunner.pauseTask(resourceId);
      }
      sendJson(response, 200, { ok: true, data: task });
      return;
    }
    const projectSnapshotPrefix = '/api/projects/';
    const projectSnapshotSuffix = '/workbench/snapshot';
    if (pathname.startsWith(projectSnapshotPrefix) && pathname.endsWith(projectSnapshotSuffix)) {
      requireMethod(request, 'GET');
      const projectId = pathname.slice(
        projectSnapshotPrefix.length,
        -projectSnapshotSuffix.length
      );
      sendJson(response, 200, {
        ok: true,
        data: await readProjectSnapshot(services, projectId)
      });
      return;
    }
    const pendingResolveMatch = pathname.match(/^\/api\/projects\/([^/]+)\/pending-assets\/resolve$/u);
    if (pendingResolveMatch) {
      if (!services.pendingAssetService) {
        throw new HttpError(503, 'PENDING_ASSET_UNAVAILABLE', '人工确认功能只在正式软件项目中可用');
      }
      requireMethod(request, 'POST');
      const decision = await readJsonBody(request);
      try {
        const data = await services.pendingAssetService.resolvePending({
          projectId: pendingResolveMatch[1],
          decision
        });
        sendJson(response, 200, { ok: true, data });
      } catch (error) {
        if (error instanceof PendingAssetServiceError) {
          throw new HttpError(error.status, error.code, error.message);
        }
        throw error;
      }
      return;
    }
    const pendingStateMatch = pathname.match(/^\/api\/projects\/([^/]+)\/pending-assets$/u);
    if (pendingStateMatch) {
      if (!services.pendingAssetService) {
        throw new HttpError(503, 'PENDING_ASSET_UNAVAILABLE', '人工确认功能只在正式软件项目中可用');
      }
      requireMethod(request, 'GET');
      await requireEmptyBody(request);
      try {
        const data = await services.pendingAssetService.getState({
          projectId: pendingStateMatch[1]
        });
        sendJson(response, 200, { ok: true, data });
      } catch (error) {
        if (error instanceof PendingAssetServiceError) {
          throw new HttpError(error.status, error.code, error.message);
        }
        throw error;
      }
      return;
    }
    throw new HttpError(404, 'NOT_FOUND', '未知 API 端点');
  };
};
