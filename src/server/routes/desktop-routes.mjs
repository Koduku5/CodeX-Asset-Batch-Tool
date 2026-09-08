import { win32 } from 'node:path';
import { exportGalleryDelivery } from '../gallery-delivery-export.mjs';

import { normalizeCanvasBaseUrl } from '../intinify-canvas-service.mjs';
import {
  canonicalSoftwareScriptsRoot,
  resolveSoftwareScriptFile
} from '../software-runtime-layout.mjs';
import { createPromptPresetStateRouteHandler } from './desktop/prompt-preset-state-routes.mjs';
import { createCodexRuntimeRouteHandler } from './desktop/codex-runtime-routes.mjs';

export function createDesktopRouteHandler(context) {
  const {
    API_ASPECT_RATIOS,
    API_IMAGE_SIZES,
    CodexAppServerStatusError,
    HttpError,
    MAX_BATCH_BODY_BYTES,
    PendingAssetServiceError,
    PipelineTaskRunnerError,
    canvasHttpError,
    cleanString,
    constantTimeTextEqual,
    decodeOverwrite,
    decodeUploadFilename,
    exactRequestKeys,
    extname,
    getApiDefaultTemplates,
    isAbsolute,
    listProjectCards,
    lstat,
    makeCatalogSummary,
    mime,
    readFile,
    readJsonBody,
    readProjectSnapshot,
    realpath,
    redactForResponse,
    relative,
    requireEmptyBody,
    requireMethod,
    resolve,
    resolvePromptTemplate,
    sameCanonicalPath,
    sendJson,
    serviceHttpError,
    validateReferenceUploadLength,
    validateResolveInput,
    validateUploadLength,
    workspaceHttpError
  } = context;

  const escapesRoot = (containment) => /^\.\.(?:[\\/]|$)/u.test(containment) || isAbsolute(containment);
  const handlePromptPresetState = createPromptPresetStateRouteHandler({
    HttpError,
    exactRequestKeys,
    readJsonBody,
    requireEmptyBody,
    requireMethod,
    sendJson
  });
  const handleCodexRuntime = createCodexRuntimeRouteHandler({
    CodexAppServerStatusError,
    HttpError,
    exactRequestKeys,
    readJsonBody,
    requireMethod,
    sendJson
  });

  const requireNativeDesktopCapability = (request, security) => {
    if (!security.nativeCapabilityToken) {
      throw new HttpError(503, 'NATIVE_BRIDGE_UNAVAILABLE', '桌面原生桥尚未启用');
    }
    if (!constantTimeTextEqual(request.headers['x-ka-native-token'], security.nativeCapabilityToken)) {
      throw new HttpError(401, 'NATIVE_BRIDGE_TOKEN_REQUIRED', '此操作只能由桌面原生桥执行');
    }
  };

  return async (request, response, pathname, services, security) => {
    const galleryExportMatch = pathname.match(/^\/desktop\/projects\/([^/]+)\/export-gallery$/u);
    if (galleryExportMatch) {
      requireMethod(request, 'POST');
      requireNativeDesktopCapability(request, security);
      await services.ensureReady();
      const projectId = galleryExportMatch[1];
      const project = await services.projectIndex.resolveProject(projectId);
      const input = exactRequestKeys(await readJsonBody(request), ['destinationRoot'], '图库交付导出');
      const operation = () => exportGalleryDelivery({ projectId, projectName: project.metadata.displayName,
        galleryService: services.galleryService, destinationRoot: input.destinationRoot });
      let result;
      try {
        result = services.projectExecutionCoordinator?.withGalleryMutationAdmission
          ? await services.projectExecutionCoordinator.withGalleryMutationAdmission(projectId, operation) : await operation();
      } catch (error) { throw serviceHttpError(error); }
      let opened = false;
      try { await security.openDirectory(result.directory); opened = true; } catch { /* Export succeeded; opening is a separate outcome. */ }
      sendJson(response, 200, { ok: true, data: { projectId, directory: result.directory, fileCount: result.fileCount, opened } });
      return;
    }
    if (await handlePromptPresetState(request, response, pathname, services)) return;
    if (await handleCodexRuntime(
      request,
      response,
      pathname,
      services,
      requireNativeDesktopCapability,
      security
    )) return;
    const apiBatchStatusMatch = pathname.match(/^\/desktop\/projects\/([^/]+)\/api-batch-status$/u);
    if (apiBatchStatusMatch) {
      requireMethod(request, 'GET');
      requireNativeDesktopCapability(request, security);
      await services.ensureReady();
      const projectId = apiBatchStatusMatch[1];
      await services.projectIndex.resolveProject(projectId);
      const status = await security.getApiBatchStatus({ projectId });
      sendJson(response, 200, { ok: true, data: status });
      return;
    }
    const apiCatalogMatch = pathname.match(/^\/desktop\/projects\/([^/]+)\/api-catalog$/u);
    if (apiCatalogMatch) {
      requireMethod(request, 'POST');
      requireNativeDesktopCapability(request, security);
      await services.ensureReady();
      const projectId = apiCatalogMatch[1];
      await services.projectIndex.resolveProject(projectId);
      const input = exactRequestKeys(await readJsonBody(request), [
        'baseUrl', 'username', 'password'
      ], '无限画板 API 登录');
      let result;
      try {
        result = await security.loadApiCatalog({
          baseUrl: input.baseUrl,
          username: input.username,
          password: input.password
        });
      } catch (error) {
        throw canvasHttpError(error);
      }
      sendJson(response, 200, {
        ok: true,
        data: { projectId, baseUrl: result.baseUrl, projects: result.projects, models: result.models }
      });
      return;
    }

    const startApiBatchMatch = pathname.match(/^\/desktop\/projects\/([^/]+)\/start-api-batch$/u);
    if (startApiBatchMatch) {
      requireMethod(request, 'POST');
      requireNativeDesktopCapability(request, security);
      if (!services.softwareWorkspace) {
        throw new HttpError(503, 'API_BATCH_UNAVAILABLE', '无限画板 API 仅在正式桌面软件中可用。');
      }
      const projectId = startApiBatchMatch[1];
      const input = exactRequestKeys(await readJsonBody(request), [
        'baseUrl', 'username', 'password', 'remoteProjectId', 'modelId', 'maxWorkers',
        'aspectRatio', 'imageSize', 'operation', 'sourceRoot', 'outputRoot', 'redrawPrompt'
        , 'promptTemplates'
      ], '无限画板 API 批量任务');
      const operation = String(input.operation ?? '');
      if (!['generate', 'directory_redraw'].includes(operation)) {
        throw new HttpError(400, 'INVALID_API_OPERATION', '请选择资产批量出图或文件夹批量修改。');
      }
      const requiredText = (key, maximumLength) => {
        const value = String(input[key] ?? '').trim();
        if (!value || value.length > maximumLength || /[\u0000\r\n]/u.test(value)) {
          throw new HttpError(400, `INVALID_${key.toUpperCase()}`, `${key} 无效。`);
        }
        return value;
      };
      const baseUrl = requiredText('baseUrl', 2048);
      try { normalizeCanvasBaseUrl(baseUrl); } catch (error) { throw canvasHttpError(error); }
      await services.ensureReady();
      const username = requiredText('username', 160);
      const password = typeof input.password === 'string' ? input.password : '';
      if (!password || password.length > 4096 || /[\u0000\r\n]/u.test(password)) {
        throw new HttpError(400, 'INVALID_API_PASSWORD', '登录密码无效。');
      }
      const remoteProjectId = requiredText('remoteProjectId', 512);
      const modelId = requiredText('modelId', 512);
      if (!Number.isInteger(input.maxWorkers) || input.maxWorkers < 1 || input.maxWorkers > 16) {
        throw new HttpError(400, 'INVALID_API_WORKERS', '并发数量必须是 1–16。');
      }
      if (!API_ASPECT_RATIOS.has(input.aspectRatio) || !API_IMAGE_SIZES.has(input.imageSize)) {
        throw new HttpError(400, 'INVALID_API_RENDER_SETTINGS', '画面比例或图片尺寸无效。');
      }
      let sourceRoot = '';
      let outputRoot = '';
      let redrawPrompt = '';
      let promptTemplates = null;
      if (operation === 'directory_redraw') {
        sourceRoot = String(input.sourceRoot ?? '').trim();
        outputRoot = String(input.outputRoot ?? '').trim();
        redrawPrompt = String(input.redrawPrompt ?? '').trim();
        const rootPath = (value) => /^[A-Za-z]:[\\/]?$/u.test(value) || /^\\\\[^\\/]+[\\/][^\\/]+[\\/]?$/u.test(value);
        if (!win32.isAbsolute(sourceRoot) || !win32.isAbsolute(outputRoot)
          || rootPath(sourceRoot) || rootPath(outputRoot)
          || sourceRoot.length > 32767 || outputRoot.length > 32767
          || sourceRoot.toLowerCase() === outputRoot.toLowerCase()) {
          throw new HttpError(400, 'INVALID_REDRAW_DIRECTORIES', '请选择两个不同且明确的原图与输出文件夹。');
        }
        if (!redrawPrompt || redrawPrompt.length > 64 * 1024 || redrawPrompt.includes('\0')) {
          throw new HttpError(400, 'INVALID_REDRAW_PROMPT', '请填写本批次统一修改要求。');
        }
      } else if (input.sourceRoot || input.outputRoot || input.redrawPrompt) {
        throw new HttpError(400, 'UNEXPECTED_REDRAW_CONFIGURATION', '资产批量出图不能携带文件夹重绘配置。');
      } else {
        const expectedSheets = ['角色', '生物', '群演', '场景', '道具'];
        if (!input.promptTemplates || typeof input.promptTemplates !== 'object' || Array.isArray(input.promptTemplates)
          || Object.keys(input.promptTemplates).length !== expectedSheets.length
          || expectedSheets.some((sheet) => typeof input.promptTemplates[sheet] !== 'string'
            || !input.promptTemplates[sheet].trim()
            || input.promptTemplates[sheet].length > 64 * 1024)) {
          throw new HttpError(400, 'INVALID_API_PROMPT_TEMPLATES', '五类 API 提示词模板必须全部填写。');
        }
        promptTemplates = Object.fromEntries(expectedSheets.map((sheet) => [sheet, input.promptTemplates[sheet].trim()]));
      }
      const start = async () => {
        const runtime = await services.softwareWorkspace.materializeProjectRuntime(projectId);
        const project = await services.projectIndex.resolveProject(projectId);
        let scriptPath;
        try {
          const scriptsRoot = await canonicalSoftwareScriptsRoot(runtime?.scriptsRoot, {
            projectRoot: project.rootPath
          });
          scriptPath = await resolveSoftwareScriptFile(
            scriptsRoot,
            ['commands', 'start_api_batch.ps1']
          );
        } catch {
          throw new HttpError(503, 'API_BATCH_UNAVAILABLE', '当前项目缺少安全的无限画板 API 执行入口。');
        }
        return security.startApiBatch({
          projectId,
          projectRoot: project.rootPath,
          scriptPath,
          configuration: {
            baseUrl, username, password, remoteProjectId, modelId,
            maxWorkers: input.maxWorkers, aspectRatio: input.aspectRatio, imageSize: input.imageSize,
            operation, sourceRoot, outputRoot, redrawPrompt, promptTemplates
          }
        });
      };
      let job;
      try {
        if (typeof services.taskRunner?.withApiBatchIdle !== 'function') {
          throw new HttpError(503, 'API_BATCH_COORDINATION_UNAVAILABLE', '无限画板 API 批量任务缺少项目互斥协调器。');
        }
        let resolveStarted;
        let rejectStarted;
        let startSettled = false;
        const started = new Promise((resolvePromise, rejectPromise) => {
          resolveStarted = resolvePromise;
          rejectStarted = rejectPromise;
        });
        const lifecycle = services.taskRunner.withApiBatchIdle(projectId, operation, async () => {
          try {
            const accepted = await start();
            startSettled = true;
            resolveStarted(accepted);
            await accepted?.completion;
          } catch (error) {
            if (!startSettled) {
              startSettled = true;
              rejectStarted(error);
            }
            throw error;
          }
        });
        void lifecycle.catch((error) => {
          if (!startSettled) {
            startSettled = true;
            rejectStarted(error);
          }
        });
        job = await started;
      } catch (error) {
        if (typeof PipelineTaskRunnerError === 'function' && error instanceof PipelineTaskRunnerError) throw error;
        throw new HttpError(
          Number.isInteger(error?.status) ? error.status : 503,
          typeof error?.code === 'string' ? error.code : 'API_BATCH_START_FAILED',
          typeof error?.message === 'string' ? error.message : '无限画板 API 批量任务启动失败'
        );
      }
      sendJson(response, 202, {
        ok: true,
        data: {
          projectId,
          started: true,
          operation,
          jobId: job?.jobId ?? null,
          status: job?.status ?? 'running',
          startedAt: job?.startedAt ?? null
        }
      });
      return;
    }

    const galleryRevisionHandoffMatch = pathname.match(
      /^\/desktop\/projects\/([^/]+)\/gallery-revisions\/(rev-batch-[a-f0-9]{32})\/prepare-handoff$/u
    );
    if (galleryRevisionHandoffMatch) {
      requireMethod(request, 'POST');
      requireNativeDesktopCapability(request, security);
      await requireEmptyBody(request);
      if (!services.galleryRevisionHandoffService) {
        throw new HttpError(503, 'GALLERY_REVISION_HANDOFF_UNAVAILABLE', '图库返修交接服务尚未启用');
      }
      const [, projectId, batchId] = galleryRevisionHandoffMatch;
      let handoff;
      try {
        handoff = await services.galleryRevisionHandoffService.createNativeBridgeHandoff({
          projectId,
          batchId
        });
      } catch (error) {
        throw serviceHttpError(error);
      }
      sendJson(response, 200, {
        ok: true,
        data: {
          projectId,
          batchId,
          lane: handoff.lane,
          dispatchAttemptId: handoff.dispatchAttemptId,
          dispatchMode: handoff.dispatchMode,
          handoffText: handoff.handoffText,
          workingDirectory: handoff.workingDirectory
        }
      });
      return;
    }

    const galleryDispatchReceiptMatch = pathname.match(
      /^\/desktop\/projects\/([^/]+)\/gallery-revisions\/(rev-batch-[a-f0-9]{32})\/dispatch-receipt$/u
    );
    if (galleryDispatchReceiptMatch) {
      requireMethod(request, 'POST');
      requireNativeDesktopCapability(request, security);
      if (!services.galleryRevisionSupervisor) {
        throw new HttpError(503, 'GALLERY_REVISION_SUPERVISOR_UNAVAILABLE', '图库任务后台协调器尚未启用');
      }
      const input = exactRequestKeys(await readJsonBody(request), [
        'lane', 'dispatchAttemptId', 'sessionDispatched', 'controllerAccepted', 'dispatchMode'
      ], '图库派发回执');
      const [, projectId, batchId] = galleryDispatchReceiptMatch;
      try {
        const status = await services.galleryRevisionSupervisor.recordDispatchReceipt({
          projectId,
          batchId,
          ...input
        });
        sendJson(response, 200, { ok: true, data: status });
      } catch (error) {
        throw serviceHttpError(error);
      }
      return;
    }

    const galleryRevisionFallbackMatch = pathname.match(
      /^\/desktop\/projects\/([^/]+)\/gallery-revisions\/(rev-batch-[a-f0-9]{32})\/dispatch-fallback$/u
    );
    if (galleryRevisionFallbackMatch) {
      requireMethod(request, 'POST');
      requireNativeDesktopCapability(request, security);
      await requireEmptyBody(request);
      if (!services.galleryRevisionSupervisor) {
        throw new HttpError(503, 'GALLERY_REVISION_SUPERVISOR_UNAVAILABLE', '图库返修调度状态服务尚未启用');
      }
      const [, projectId, batchId] = galleryRevisionFallbackMatch;
      let status;
      try {
        status = await services.galleryRevisionSupervisor.markManualHandoff({ projectId, batchId });
      } catch (error) {
        throw serviceHttpError(error);
      }
      sendJson(response, 200, {
        ok: true,
        data: { projectId, batchId, status: status.status, reason: status.reason }
      });
      return;
    }

    if (pathname === '/desktop/builtin-generation/pending-actions') {
      requireMethod(request, 'GET');
      requireNativeDesktopCapability(request, security);
      if (!services.builtinGenerationSupervisor) {
        throw new HttpError(503, 'BUILTIN_GENERATION_SUPERVISOR_UNAVAILABLE', '内置出图后台协调器尚未启用');
      }
      try {
        sendJson(response, 200, {
          ok: true,
          data: { actions: await services.builtinGenerationSupervisor.listPendingActions() }
        });
      } catch (error) {
        throw serviceHttpError(error);
      }
      return;
    }
    if (pathname === '/desktop/gallery-revisions/pending-actions') {
      requireMethod(request, 'GET');
      requireNativeDesktopCapability(request, security);
      if (!services.galleryRevisionSupervisor) {
        throw new HttpError(503, 'GALLERY_REVISION_SUPERVISOR_UNAVAILABLE', '图库任务后台协调器尚未启用');
      }
      try {
        sendJson(response, 200, {
          ok: true,
          data: { actions: await services.galleryRevisionSupervisor.listPendingActions() }
        });
      } catch (error) {
        throw serviceHttpError(error);
      }
      return;
    }
    const builtinDispatchMatch = pathname.match(
      /^\/desktop\/projects\/([^/]+)\/builtin-generation\/dispatch$/u
    );
    if (builtinDispatchMatch) {
      requireMethod(request, 'POST');
      requireNativeDesktopCapability(request, security);
      if (!services.builtinGenerationSupervisor) {
        throw new HttpError(503, 'BUILTIN_GENERATION_SUPERVISOR_UNAVAILABLE', '内置出图后台协调器尚未启用');
      }
      const input = exactRequestKeys(await readJsonBody(request), ['runId'], '内置出图派发请求');
      try {
        const dispatch = await services.builtinGenerationSupervisor.prepareDispatch({
          projectId: builtinDispatchMatch[1],
          runId: input.runId
        });
        sendJson(response, 200, { ok: true, data: dispatch });
      } catch (error) {
        throw serviceHttpError(error);
      }
      return;
    }
    const builtinDispatchReceiptMatch = pathname.match(
      /^\/desktop\/projects\/([^/]+)\/builtin-generation\/dispatch-receipt$/u
    );
    if (builtinDispatchReceiptMatch) {
      requireMethod(request, 'POST');
      requireNativeDesktopCapability(request, security);
      if (!services.builtinGenerationSupervisor) {
        throw new HttpError(503, 'BUILTIN_GENERATION_SUPERVISOR_UNAVAILABLE', '内置出图后台协调器尚未启用');
      }
      const input = exactRequestKeys(await readJsonBody(request), [
        'runId', 'attemptId', 'sessionDispatched', 'codexOpened', 'dispatchMode'
      ], '内置出图派发回执');
      if (typeof input.sessionDispatched !== 'boolean'
        || typeof input.codexOpened !== 'boolean'
        || input.dispatchMode !== 'codex-desktop-task') {
        throw new HttpError(400, 'INVALID_DISPATCH_RECEIPT', '内置出图派发回执无效');
      }
      try {
        const status = await services.builtinGenerationSupervisor.recordDispatch({
          projectId: builtinDispatchReceiptMatch[1],
          ...input
        });
        sendJson(response, 200, { ok: true, data: status });
      } catch (error) {
        throw serviceHttpError(error);
      }
      return;
    }
    const apiSettingsMatch = pathname.match(/^\/desktop\/projects\/([^/]+)\/open-api-settings$/u);
    if (apiSettingsMatch) {
      requireMethod(request, 'POST');
      requireNativeDesktopCapability(request, security);
      if (!services.softwareWorkspace) {
        throw new HttpError(503, 'API_SETTINGS_UNAVAILABLE', '无限画板 API 配置只在正式桌面软件中可用');
      }
      await services.ensureReady();
      const projectId = apiSettingsMatch[1];
      const input = exactRequestKeys(await readJsonBody(request), [
        'baseUrl', 'username', 'password', 'maxWorkers', 'aspectRatio', 'imageSize'
      ], '无限画板 API 配置');
      const baseUrl = String(input.baseUrl ?? '').trim();
      const username = String(input.username ?? '').trim();
      const password = typeof input.password === 'string' ? input.password : '';
      let parsedBaseUrl;
      try { parsedBaseUrl = new URL(baseUrl); } catch {
        throw new HttpError(400, 'INVALID_API_BASE_URL', '服务地址不是有效的 HTTP(S) 地址');
      }
      if (!['http:', 'https:'].includes(parsedBaseUrl.protocol)
        || parsedBaseUrl.username || parsedBaseUrl.password || parsedBaseUrl.search || parsedBaseUrl.hash
        || baseUrl.length > 2048) {
        throw new HttpError(400, 'INVALID_API_BASE_URL', '服务地址格式不符合无限画板 API 要求');
      }
      if (!username || username.length > 160 || /[\u0000-\u001f\u007f]/u.test(username)) {
        throw new HttpError(400, 'INVALID_API_USERNAME', '登录账号无效');
      }
      if (!password || password.length > 4096 || /[\u0000\r\n]/u.test(password)) {
        throw new HttpError(400, 'INVALID_API_PASSWORD', '登录密码无效');
      }
      if (!Number.isInteger(input.maxWorkers) || input.maxWorkers < 1 || input.maxWorkers > 16) {
        throw new HttpError(400, 'INVALID_API_WORKERS', '并发数量必须是 1–16');
      }
      if (!API_ASPECT_RATIOS.has(input.aspectRatio) || !API_IMAGE_SIZES.has(input.imageSize)) {
        throw new HttpError(400, 'INVALID_API_RENDER_SETTINGS', '画面比例或图片尺寸无效');
      }
      const project = await services.projectIndex.resolveProject(projectId);
      sendJson(response, 200, {
        ok: true,
        data: {
          projectId: project.metadata?.projectId ?? projectId,
          configured: true,
          opened: false,
          deprecated: true
        }
      });
      return;
    }

    const match = pathname.match(/^\/desktop\/projects\/([^/]+)\/open-directory\/(project|output)$/u);
    if (!match) throw new HttpError(404, 'NOT_FOUND', '未知桌面端点');
    requireMethod(request, 'POST');
    await services.ensureReady();
    const project = await services.projectIndex.resolveProject(match[1]);
    const kind = match[2];
    let targetRoot = project.rootPath;
    if (kind === 'output') {
      const expectedSegment = '\u8f93\u51fa';
      const candidate = resolve(project.rootPath, expectedSegment);
      const info = await lstat(candidate).catch(() => null);
      const canonical = info && !info.isSymbolicLink() && info.isDirectory()
        ? await realpath(candidate).catch(() => null)
        : null;
      if (!canonical || relative(project.rootPath, canonical) !== expectedSegment) {
        throw new HttpError(403, 'PROJECT_DIRECTORY_UNSAFE', '项目输出文件夹不可用或不安全');
      }
      targetRoot = canonical;
    }
    await security.openDirectory(targetRoot);
    const verified = await services.projectIndex.resolveProject(match[1]);
    if (!sameCanonicalPath(verified.rootPath, project.rootPath) || verified.identity !== project.identity) {
      throw new HttpError(503, 'PROJECT_ROOT_CHANGED', '项目根在打开期间发生变化');
    }
    sendJson(response, 200, {
      ok: true,
      data: { projectId: project.metadata.projectId, kind, opened: true }
    });
  };
}
