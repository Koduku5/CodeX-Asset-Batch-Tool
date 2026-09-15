import { readProductionWorkbench } from '../../production-workbench-service.mjs';
import { createProductionWorkbenchOperations } from '../../production-workbench-operations.mjs';
import { readProductionWorkbenchStatus } from '../../production-workbench-status.mjs';
import { readProductionWorkbenchIndex } from '../../production-workbench-index.mjs';
import { readProductionWorkbenchWorkspace } from '../../production-workbench-workspace.mjs';
import { readProductionWorkbenchEvidencePage, writeProductionWorkbenchEvidenceDataset } from '../../production-workbench-evidence-pages.mjs';
import { productionDigest, readProductionContent } from '../../production-workbench-storage.mjs';
import { readProductionWorkbenchChangeSetReceipt } from '../../production-workbench-change-set.mjs';
import { coalesceProductionWorkbenchPageCacheRebuild, readProductionWorkbenchPageCacheWorld } from '../../production-workbench-page-cache.mjs';

export async function handleProductionWorkbenchApiRoute({ request, response, pathname, services, context }) {
  const match = pathname.match(/^\/api\/projects\/([^/]+)\/production-workbench(?:\/(status|index|world)|\/workspace\/([^/]+)|\/evidence\/([^/]+)\/(identity|relationships|occurrences|visual|setting|importance)|\/review-editor\/([^/]+)|\/production\/operations\/([^/]+)|\/review\/operations\/([^/]+)|\/production\/(generate|world|asset|lock))?$/u);
  if (!match) return false;
  const { requireMethod, requireEmptyBody, sendJson, serviceHttpError, readJsonBody, exactRequestKeys } = context;
  const status = match[2] === 'status';
  const index = match[2] === 'index';
  const world = match[2] === 'world';
  const workspaceKey = match[3] ? decodeURIComponent(match[3]) : null;
  const evidenceKey = match[4] ? decodeURIComponent(match[4]) : null;
  const evidenceKind = match[5] ?? null;
  const reviewEditorKey = match[6] ? decodeURIComponent(match[6]) : null;
  const operationKey = match[7] ? decodeURIComponent(match[7]) : null;
  const reviewOperationKey = match[8] ? decodeURIComponent(match[8]) : null;
  const action = match[9];
  requireMethod(request, !action ? 'GET' : ['generate', 'lock'].includes(action) ? 'POST' : 'PUT');
  if (!action) await requireEmptyBody(request);
  await services.ensureReady();
  try {
    const project = await services.softwareWorkspace.getProject(match[1]);
    const rebuildPageCache = () => coalesceProductionWorkbenchPageCacheRebuild(project,
      () => readProductionWorkbench(project, { workspaceRoot: services.softwareWorkspace.workspaceRoot }));
    if (reviewOperationKey) {
      const changeSet = await readProductionWorkbenchChangeSetReceipt(project, reviewOperationKey);
      sendJson(response, 200, { ok: true, data: { completed: Boolean(changeSet), changeSet } });
      return true;
    }
    if (operationKey) {
      if (!operationKey.trim() || operationKey.length > 200) throw Object.assign(new Error('操作标识无效'),
        { code: 'INVALID_OPERATION_ID', status: 400 });
      const state = await readProductionContent(project.projectRoot);
      sendJson(response, 200, { ok: true,
        data: { completed: Boolean(state?.operations?.[productionDigest(operationKey)]) } });
      return true;
    }
    if (evidenceKey && evidenceKind) {
      const requestUrl = new URL(request.url ?? pathname, 'http://127.0.0.1');
      const cursor = requestUrl.searchParams.get('cursor');
      const requestedLimit = requestUrl.searchParams.get('limit');
      const limit = requestedLimit === null ? 50 : Number(requestedLimit);
      let data = await readProductionWorkbenchEvidencePage(project,
        { key: evidenceKey, kind: evidenceKind, cursor, limit });
      if (!data) {
        // Evidence is attached to an installed cache generation. If a direct
        // deep link arrives after cache deletion or an authority change,
        // establish the current lightweight generation before projecting only
        // the requested evidence kind.
        if (!await readProductionWorkbenchIndex(project)) await rebuildPageCache();
        const workbench = await readProductionWorkbench(project,
          { workspaceRoot: services.softwareWorkspace.workspaceRoot, writeReadModels: false });
        await writeProductionWorkbenchEvidenceDataset(project.projectRoot, workbench, evidenceKey, evidenceKind);
        data = await readProductionWorkbenchEvidencePage(project,
          { key: evidenceKey, kind: evidenceKind, cursor, limit });
      }
      if (!data) throw Object.assign(new Error('所选资产证据已改变或不存在'),
        { code: 'PRODUCTION_EVIDENCE_NOT_FOUND', status: 404 });
      sendJson(response, 200, { ok: true, data }); return true;
    }
    if (reviewEditorKey) {
      const data = await readProductionWorkbench(project,
        { workspaceRoot: services.softwareWorkspace.workspaceRoot, writeReadModels: false });
      const asset = data.assets.find(item => item.key === reviewEditorKey);
      if (!asset) throw Object.assign(new Error('所选审核条目已改变或不存在'),
        { code: 'PRODUCTION_REVIEW_EDITOR_NOT_FOUND', status: 404 });
      sendJson(response, 200, { ok: true, data: { schemaVersion: 1, projectId: project.projectId,
        revision: data.revision, asset, review: { ...data.review, cases: [] } } });
      return true;
    }
    if (workspaceKey) {
      let resolvedKey = workspaceKey;
      if (workspaceKey === 'default') {
        let reviewIndex = await readProductionWorkbenchIndex(project);
        if (!reviewIndex) {
          await rebuildPageCache();
          reviewIndex = await readProductionWorkbenchIndex(project);
        }
        resolvedKey = reviewIndex?.items?.[0]?.key ?? '';
      }
      let data = resolvedKey ? await readProductionWorkbenchWorkspace(project, resolvedKey) : null;
      if (!data) {
        await rebuildPageCache();
        data = resolvedKey ? await readProductionWorkbenchWorkspace(project, resolvedKey) : null;
      }
      if (!data) throw Object.assign(new Error('所选资产已改变或不存在'),
        { code: 'PRODUCTION_WORKSPACE_NOT_FOUND', status: 404 });
      sendJson(response, 200, { ok: true, data }); return true;
    }
    if (status || index || world) {
      if (world) {
        let data = await readProductionWorkbenchPageCacheWorld(project);
        if (!data) { await rebuildPageCache(); data = await readProductionWorkbenchPageCacheWorld(project); }
        if (!data) throw Object.assign(new Error('世界观资料建立失败'),
          { code: 'PRODUCTION_WORLD_NOT_READY', status: 409 });
        sendJson(response, 200, { ok: true, data });
        return true;
      }
      if (index) {
        let data = await readProductionWorkbenchIndex(project);
        if (!data) {
          await rebuildPageCache();
          data = await readProductionWorkbenchIndex(project);
        }
        if (!data) throw Object.assign(new Error('制作队列索引建立失败'),
          { code: 'PRODUCTION_INDEX_NOT_READY', status: 409 });
        sendJson(response, 200, { ok: true, data });
        return true;
      }
      const data = await readProductionWorkbenchStatus(project);
      if (!data) throw Object.assign(new Error('制作队列轻量状态建立失败'),
        { code: 'PRODUCTION_STATUS_NOT_READY', status: 409 });
      sendJson(response, 200, { ok: true, data });
      return true;
    }
    if (action) {
      const keys = ['expectedRevision', 'operationId', ...(action === 'world' ? ['genre', 'text']
        : action === 'asset' ? ['assetKey', 'text'] : [])];
      const input = exactRequestKeys(await readJsonBody(request), keys, '制作内容请求');
      const operations = createProductionWorkbenchOperations({ workspace: services.softwareWorkspace,
        supervisor: services.screenplayPipelineSupervisor, delivery: services.screenplayPipelineDeliveryService });
      const result = await operations[action === 'world' ? 'saveWorld' : action === 'asset' ? 'saveAsset' : action]({
        projectId: project.projectId, ...input, ...(['world', 'asset', 'lock'].includes(action) ? { responseMode: 'delta' } : {}) });
      sendJson(response, action === 'generate' ? 202 : 200, { ok: true, data: result });
      return true;
    }
    throw Object.assign(new Error('旧整包工作台读取已移除，请使用状态、索引、当前资料和按需证据接口。'),
      { code: 'PRODUCTION_WORKBENCH_MONOLITH_REMOVED', status: 404 });
  } catch (error) { throw serviceHttpError(error); }
  return true;
}
