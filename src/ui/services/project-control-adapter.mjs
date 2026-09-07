import {
  CANONICAL_PIPELINE_STAGE_IDS
} from '../../shared/pipeline-stage-descriptors.mjs';
import { createProjectControlAssetTableClient } from './project-control-asset-table-client.mjs';
import { createProjectControlScreenplayClient } from './project-control-screenplay-client.mjs';

export const PROJECT_CONTROL_ACTIONS = Object.freeze([
  'environment-check',
  'split',
  'validate-and-build-workbook',
  'build-builtin-queue',
  'analyze-screenplay',
  'build-scoped-workbook',
  'build-world-overview',
  'complete-asset-visual-specs',
  'classify-prompt-branches',
  'finalize-after-confirmation',
  'run-full-pipeline',
  'run-split-stage',
  'run-analysis-stage',
  'run-world-overview-stage',
  'run-asset-visual-specs-stage',
  'run-excel-stage'
]);
export const MAX_SCREENPLAY_BYTES = 200 * 1024 * 1024;
export const MAX_EXTERNAL_ASSET_WORKBOOK_BYTES = 50 * 1024 * 1024;

const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const ACTIONS = new Set(PROJECT_CONTROL_ACTIONS);
const WORKBOOK_ASSET_TYPES = new Set(['characters', 'creatures', 'extras', 'scenes', 'props']);
const STATUSES = new Set([
  'queued', 'running', 'pausing', 'succeeded', 'failed', 'paused', 'waiting_for_review'
]);
const PIPELINE_STAGE_ID_SET = new Set(CANONICAL_PIPELINE_STAGE_IDS);
const MAX_STAGE_ELAPSED_SECONDS = 365 * 24 * 60 * 60;

export class ProjectControlError extends Error {
  constructor(code, message, cause = null) {
    super(message);
    this.name = 'ProjectControlError';
    this.code = code;
    this.cause = cause;
    this.details = cause?.details ?? null;
  }
}

const fail = (code, message, cause = null) => {
  throw new ProjectControlError(code, message, cause);
};
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const exactKeys = (value, required, optional = [], label = '响应') => {
  if (!isRecord(value)) fail('INVALID_RESPONSE', `${label} 必须是对象`);
  const allowed = new Set([...required, ...optional]);
  const missing = required.filter((key) => !Object.hasOwn(value, key));
  const unknown = Object.keys(value).filter((key) => !allowed.has(key));
  if (missing.length || unknown.length) fail('INVALID_RESPONSE', `${label} 字段不符合接口约定`);
};
const shortText = (value, label, max = 160, { nullable = false } = {}) => {
  if (nullable && value === null) return null;
  if (typeof value !== 'string' || !value.length || value.length > max || /[\u0000-\u001f\u007f]/u.test(value)) {
    fail('INVALID_RESPONSE', `${label} 无效`);
  }
  return value;
};
const projectId = (value) => {
  if (typeof value !== 'string' || !PROJECT_ID.test(value)) fail('INVALID_PROJECT_ID', '项目编号无效');
  return value;
};
const taskId = (value) => {
  if (typeof value !== 'string' || !TASK_ID.test(value)) fail('INVALID_TASK_ID', '任务编号无效');
  return value;
};
const timestamp = (value, label, { nullable = false } = {}) => {
  if (nullable && value === null) return null;
  shortText(value, label, 64);
  if (!Number.isFinite(Date.parse(value))) fail('INVALID_RESPONSE', `${label} 不是有效时间`);
  return value;
};
const isSafeDisplayName = (value) => typeof value === 'string'
  && value.length >= 1
  && value.length <= 80
  && value === value.normalize('NFC')
  && value === value.trim()
  && value !== '.'
  && value !== '..'
  && !/[\u0000-\u001f\u007f<>:"/\\|?*]/u.test(value)
  && !/[. ]$/u.test(value);
const projectDto = (value) => {
  exactKeys(value, ['projectId', 'displayName', 'storageMode', 'availability'], [], 'project');
  if (
    value.storageMode !== 'isolated-project'
    || value.availability !== 'available'
    || !isSafeDisplayName(value.displayName)
  ) {
    fail('INVALID_RESPONSE', '项目必须是名称安全且可用的隔离项目');
  }
  return Object.freeze({
    projectId: projectId(value.projectId),
    displayName: value.displayName,
    storageMode: value.storageMode,
    availability: value.availability
  });
};
const deletedProjectDto = (value) => {
  exactKeys(value, ['projectId', 'deleted'], [], 'deletedProject');
  if (value.deleted !== true) fail('INVALID_RESPONSE', '删除项目回执无效');
  return Object.freeze({ projectId: projectId(value.projectId), deleted: true });
};
const taskDto = (value) => {
  exactKeys(value, [
    'taskId', 'projectId', 'action', 'status', 'queuedAt', 'startedAt', 'finishedAt', 'exitCode', 'log'
  ], [
    'failure', 'workflowStatus', 'qualityFlags', 'reviewBudget', 'pendingReviewCases'
  ], 'task');
  if (!ACTIONS.has(value.action) || !STATUSES.has(value.status)) fail('INVALID_RESPONSE', '任务动作或状态无效');
  if (value.exitCode !== null && !Number.isSafeInteger(value.exitCode)) fail('INVALID_RESPONSE', '任务退出码无效');
  exactKeys(value.log, ['text', 'truncated'], [], 'task.log');
  if (typeof value.log.text !== 'string' || value.log.text.length > 100_000 || typeof value.log.truncated !== 'boolean') {
    fail('INVALID_RESPONSE', '任务日志无效');
  }
  if (value.failure !== undefined && value.failure !== null) {
    exactKeys(value.failure, ['code', 'message'], [], 'task.failure');
    if (!/^[A-Z][A-Z0-9_]{1,63}$/u.test(value.failure.code)) fail('INVALID_RESPONSE', '任务失败码无效');
    shortText(value.failure.message, '任务失败信息', 4096);
  }
  if (value.workflowStatus !== undefined
    && !['WAITING_FOR_REVIEW', 'COMPLETED'].includes(value.workflowStatus)) {
    fail('INVALID_RESPONSE', '任务工作流状态无效');
  }
  if (value.qualityFlags !== undefined && (!Array.isArray(value.qualityFlags)
    || value.qualityFlags.some((flag) => typeof flag !== 'string' || flag.length > 64))) {
    fail('INVALID_RESPONSE', '任务质量标记无效');
  }
  if (value.pendingReviewCases !== undefined
    && (!Number.isSafeInteger(value.pendingReviewCases) || value.pendingReviewCases < 0)) {
    fail('INVALID_RESPONSE', '任务人工审核数量无效');
  }
  return Object.freeze({
    taskId: taskId(value.taskId),
    projectId: projectId(value.projectId),
    action: value.action,
    status: value.status,
    queuedAt: timestamp(value.queuedAt, 'queuedAt'),
    startedAt: timestamp(value.startedAt, 'startedAt', { nullable: true }),
    finishedAt: timestamp(value.finishedAt, 'finishedAt', { nullable: true }),
    exitCode: value.exitCode,
    failure: value.failure === undefined || value.failure === null
      ? null
      : Object.freeze({ code: value.failure.code, message: value.failure.message }),
    ...(value.workflowStatus !== undefined ? {
      workflowStatus: value.workflowStatus,
      qualityFlags: Object.freeze([...(value.qualityFlags ?? [])]),
      reviewBudget: value.reviewBudget ?? null,
      pendingReviewCases: value.pendingReviewCases ?? 0,
    } : {}),
    log: Object.freeze({ text: value.log.text, truncated: value.log.truncated })
  });
};
const taskListDto = (value) => {
  exactKeys(value, ['tasks'], [], 'taskList');
  if (!Array.isArray(value.tasks) || value.tasks.length > 2048) fail('INVALID_RESPONSE', '任务列表无效');
  return Object.freeze({ tasks: Object.freeze(value.tasks.map(taskDto)) });
};
const stageTimings = (value, label = 'stages') => {
  if (!isRecord(value) || Object.keys(value).some((key) => !PIPELINE_STAGE_ID_SET.has(key))) {
    fail('INVALID_STAGE_TIMINGS', `${label} 无效`);
  }
  const result = {};
  for (const stageId of CANONICAL_PIPELINE_STAGE_IDS) {
    if (!Object.hasOwn(value, stageId)) continue;
    const seconds = value[stageId];
    if (!Number.isInteger(seconds) || seconds < 0 || seconds > MAX_STAGE_ELAPSED_SECONDS) {
      fail('INVALID_STAGE_TIMINGS', `${label}.${stageId} 无效`);
    }
    result[stageId] = seconds;
  }
  return Object.freeze(result);
};
const stageTimingsDto = (value) => {
  exactKeys(value, ['version', 'projectId', 'stages'], [], 'stageTimings');
  if (value.version !== 1) fail('INVALID_RESPONSE', '阶段用时版本无效');
  return Object.freeze({ version: 1, projectId: projectId(value.projectId), stages: stageTimings(value.stages) });
};

const envelopeData = (value, validator, label) => {
  exactKeys(value, ['ok', 'data'], [], `${label} envelope`);
  if (value.ok !== true) fail('INVALID_RESPONSE', `${label} 响应信封无效`);
  return validator(value.data);
};
const normalizeBaseUrl = (value) => String(value || '').replace(/\/+$/u, '');
const defaultBridge = () => globalThis.promptStudioProjectBridge ?? globalThis.kaProjectBridge ?? null;
const asTransportError = (error, code, message) => error instanceof ProjectControlError
  ? error
  : new ProjectControlError(code, error?.message || message, error);

const displayNameInput = (value) => {
  if (typeof value !== 'string') fail('INVALID_DISPLAY_NAME', '请输入项目名称');
  const normalized = value.normalize('NFC').replace(/[\r\n\t]+/gu, ' ').trim();
  if (!isSafeDisplayName(normalized)) {
    fail('INVALID_DISPLAY_NAME', '项目名称必须为 1 到 80 个字符，且不能包含路径字符');
  }
  return normalized;
};

const assetTableClient = createProjectControlAssetTableClient({
  asTransportError,
  exactKeys,
  fail,
  isRecord,
  maximumBytes: MAX_EXTERNAL_ASSET_WORKBOOK_BYTES,
  projectId,
  shortText,
  timestamp
});
const screenplayClient = createProjectControlScreenplayClient({
  asTransportError,
  displayNameInput,
  envelopeData,
  exactKeys,
  fail,
  isRecord,
  maximumBytes: MAX_SCREENPLAY_BYTES,
  projectDto,
  projectId,
  shortText
});

export class ProjectControlAdapter {
  async seriesRequest(id, suffix = '', method = 'GET', body) {
    return this.requestJson(`/api/projects/${encodeURIComponent(projectId(id))}/series-assets${suffix}`,
      { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) },
      (value) => value, 'seriesAssets');
  }
  readSeriesSettings(id) { return this.seriesRequest(id); }
  saveSeriesSettings(id, settings) { return this.seriesRequest(id, '', 'PUT', settings); }
  listSeries(id) { return this.seriesRequest(id, '/catalog'); }
  createSeries(id, name) { return this.seriesRequest(id, '/catalog', 'POST', { name }); }

  constructor({ bridge = defaultBridge(), fetchImpl = globalThis.fetch?.bind(globalThis), baseUrl = '' } = {}) {
    this.bridge = bridge;
    this.fetchImpl = fetchImpl;
    this.baseUrl = normalizeBaseUrl(baseUrl);
  }

  async createProject({ displayName }) {
    const request = { displayName: displayNameInput(displayName) };
    try {
      if (typeof this.bridge?.createProject === 'function') {
        return envelopeData(await this.bridge.createProject(request), projectDto, 'createProject');
      }
      return this.requestJson('/api/projects', { method: 'POST', body: JSON.stringify(request) }, projectDto, 'createProject');
    } catch (error) {
      throw asTransportError(error, 'CREATE_PROJECT_FAILED', '新建项目失败');
    }
  }

  async createProjectFromScreenplay({ displayName, file }) {
    return screenplayClient.create(this, { displayName, file });
  }

  async renameProject({ projectId: requestedProjectId, displayName }) {
    const id = projectId(requestedProjectId);
    const normalizedName = displayNameInput(displayName);
    const request = { displayName: normalizedName };
    try {
      const result = typeof this.bridge?.renameProject === 'function'
        ? envelopeData(await this.bridge.renameProject({ projectId: id, ...request }), projectDto, 'renameProject')
        : await this.requestJson(
          `/api/projects/${encodeURIComponent(id)}`,
          { method: 'PATCH', body: JSON.stringify(request) },
          projectDto,
          'renameProject'
        );
      if (result.projectId !== id || result.displayName !== normalizedName) {
        fail('PROJECT_MISMATCH', '重命名结果与请求项目不一致');
      }
      return result;
    } catch (error) {
      throw asTransportError(error, 'RENAME_PROJECT_FAILED', '重命名项目失败');
    }
  }

  async deleteProject({ projectId: requestedProjectId }) {
    const id = projectId(requestedProjectId);
    try {
      const result = typeof this.bridge?.deleteProject === 'function'
        ? envelopeData(await this.bridge.deleteProject({ projectId: id }), deletedProjectDto, 'deleteProject')
        : await this.requestJson(
          `/api/projects/${encodeURIComponent(id)}`,
          { method: 'DELETE' },
          deletedProjectDto,
          'deleteProject'
        );
      if (result.projectId !== id) fail('PROJECT_MISMATCH', '删除结果不属于请求项目');
      return result;
    } catch (error) {
      throw asTransportError(error, 'DELETE_PROJECT_FAILED', '删除项目失败');
    }
  }

  async getStageTimings({ projectId: requestedProjectId }) {
    const id = projectId(requestedProjectId);
    try {
      const result = await this.requestJson(
        `/api/projects/${encodeURIComponent(id)}/stage-timings`,
        { method: 'GET' },
        stageTimingsDto,
        'getStageTimings'
      );
      if (result.projectId !== id) fail('PROJECT_MISMATCH', '阶段用时不属于请求项目');
      return result;
    } catch (error) {
      throw asTransportError(error, 'GET_STAGE_TIMINGS_FAILED', '读取阶段用时失败');
    }
  }

  async saveStageTimings({ projectId: requestedProjectId, stages }) {
    const id = projectId(requestedProjectId);
    const normalizedStages = stageTimings(stages, '阶段用时');
    try {
      const result = await this.requestJson(
        `/api/projects/${encodeURIComponent(id)}/stage-timings`,
        { method: 'PUT', body: JSON.stringify({ stages: normalizedStages }) },
        stageTimingsDto,
        'saveStageTimings'
      );
      if (result.projectId !== id) fail('PROJECT_MISMATCH', '阶段用时保存到了其他项目');
      return result;
    } catch (error) {
      throw asTransportError(error, 'SAVE_STAGE_TIMINGS_FAILED', '保存阶段用时失败');
    }
  }

  async uploadScreenplay({ projectId: requestedProjectId, file, overwrite = false }) {
    return screenplayClient.upload(this, {
      projectId: requestedProjectId, file, overwrite
    });
  }

  async getScreenplayPipelineStatus({ projectId: requestedProjectId }) {
    return screenplayClient.pipeline(this, 'status', { projectId: requestedProjectId });
  }

  async startScreenplayPipeline({ projectId: requestedProjectId }) {
    return screenplayClient.pipeline(this, 'start', { projectId: requestedProjectId });
  }

  async scheduleScreenplayPipeline({ projectId: requestedProjectId, operationId }) {
    return screenplayClient.pipeline(this, 'schedule', { projectId: requestedProjectId, operationId });
  }

  async pauseScreenplayPipeline({ projectId: requestedProjectId, operationId }) {
    return screenplayClient.pipeline(this, 'pause', { projectId: requestedProjectId, operationId });
  }

  async continueScreenplayPipeline({ projectId: requestedProjectId, operationId }) {
    return screenplayClient.pipeline(this, 'continue', { projectId: requestedProjectId, operationId });
  }

  async cancelScreenplayPipeline({ projectId: requestedProjectId, operationId }) {
    return screenplayClient.pipeline(this, 'cancel', { projectId: requestedProjectId, operationId });
  }

  async recoverScreenplayPipeline({ projectId: requestedProjectId }) {
    return screenplayClient.pipeline(this, 'recover', { projectId: requestedProjectId });
  }

  async startScreenplayReview({ projectId: requestedProjectId }) {
    return screenplayClient.pipeline(this, 'review', { projectId: requestedProjectId });
  }

  async applyScreenplayReviewCommand({
    projectId: requestedProjectId, sourceRevision, operationId, command
  }) {
    return screenplayClient.pipeline(this, 'reviewCommand', {
      projectId: requestedProjectId, sourceRevision, operationId, command
    });
  }

  async undoScreenplayReview({ projectId: requestedProjectId, sourceRevision, operationId }) {
    return screenplayClient.pipeline(this, 'reviewUndo', {
      projectId: requestedProjectId, sourceRevision, operationId
    });
  }

  async sealScreenplayReview({ projectId: requestedProjectId, sourceRevision, operationId }) {
    return screenplayClient.pipeline(this, 'reviewSeal', {
      projectId: requestedProjectId, sourceRevision, operationId
    });
  }

  async generateScreenplayWorldOverview({ projectId: requestedProjectId, operationId }) {
    return screenplayClient.pipeline(this, 'world', { projectId: requestedProjectId, operationId });
  }

  async generateScreenplayProductionNotes({ projectId: requestedProjectId, operationId }) {
    return screenplayClient.pipeline(this, 'notes', { projectId: requestedProjectId, operationId });
  }

  async generateScreenplayExcel({ projectId: requestedProjectId, operationId }) {
    return screenplayClient.pipeline(this, 'excel', { projectId: requestedProjectId, operationId });
  }

  async finishScreenplayPipeline({ projectId: requestedProjectId, operationId }) {
    return screenplayClient.pipeline(this, 'finish', { projectId: requestedProjectId, operationId });
  }

  async registerExternalAssetWorkbook({ projectId: requestedProjectId, file }) {
    return assetTableClient.register(this, { projectId: requestedProjectId, file });
  }

  async buildQueueFromAssetTable({ projectId: requestedProjectId, file }) {
    return assetTableClient.buildQueue(this, { projectId: requestedProjectId, file });
  }

  async startTask({
    projectId: requestedProjectId,
    action,
    workbookEpisodeStart,
    workbookEpisodeEnd,
    workbookAssetTypes
  }) {
    const id = projectId(requestedProjectId);
    if (!ACTIONS.has(action)) fail('INVALID_ACTION', `只允许任务：${PROJECT_CONTROL_ACTIONS.join(', ')}`);
    workbookEpisodeStart ??= null;
    workbookEpisodeEnd ??= null;
    workbookAssetTypes ??= [];
    if (!Array.isArray(workbookAssetTypes)
      || workbookAssetTypes.some((item) => !WORKBOOK_ASSET_TYPES.has(item))
      || new Set(workbookAssetTypes).size !== workbookAssetTypes.length) {
      fail('INVALID_WORKBOOK_SCOPE', '资产表类型范围无效');
    }
    if (action === 'build-scoped-workbook') {
      if (!Number.isInteger(workbookEpisodeStart) || !Number.isInteger(workbookEpisodeEnd)
        || workbookEpisodeStart < 1 || workbookEpisodeEnd > 10000
        || workbookEpisodeStart > workbookEpisodeEnd || !workbookAssetTypes.length) {
        fail('INVALID_WORKBOOK_SCOPE', '局部资产表必须指定有效的闭区间集数和至少一种资产类型');
      }
    } else if (workbookEpisodeStart !== null || workbookEpisodeEnd !== null || workbookAssetTypes.length) {
      fail('INVALID_TASK_INPUT', '只有局部资产表任务可以指定集数和资产类型');
    }
    const hasWorkbookScope = action === 'build-scoped-workbook';
    const taskInput = hasWorkbookScope
      ? { projectId: id, action, workbookEpisodeStart, workbookEpisodeEnd, workbookAssetTypes }
      : { projectId: id, action };
    const requestBody = hasWorkbookScope
      ? { action, workbookEpisodeStart, workbookEpisodeEnd, workbookAssetTypes }
      : { action };
    try {
      const result = typeof this.bridge?.startProjectTask === 'function'
        ? envelopeData(await this.bridge.startProjectTask(taskInput), taskDto, 'startProjectTask')
        : await this.requestJson(
          `/api/projects/${encodeURIComponent(id)}/tasks`,
          { method: 'POST', body: JSON.stringify(requestBody) },
          taskDto,
          'startProjectTask'
        );
      if (result.projectId !== id || result.action !== action) fail('TASK_MISMATCH', '启动结果与请求任务不一致');
      return result;
    } catch (error) {
      throw asTransportError(error, 'START_TASK_FAILED', '启动任务失败');
    }
  }

  async getTask({ projectId: requestedProjectId, taskId: requestedTaskId }) {
    const id = projectId(requestedProjectId);
    const requested = taskId(requestedTaskId);
    try {
      const result = typeof this.bridge?.getProjectTask === 'function'
        ? envelopeData(await this.bridge.getProjectTask({ projectId: id, taskId: requested }), taskDto, 'getProjectTask')
        : await this.requestJson(
          `/api/projects/${encodeURIComponent(id)}/tasks/${encodeURIComponent(requested)}`,
          { method: 'GET' },
          taskDto,
          'getProjectTask'
        );
      if (result.projectId !== id || result.taskId !== requested) fail('TASK_MISMATCH', '任务状态与请求不一致');
      return result;
    } catch (error) {
      throw asTransportError(error, 'GET_TASK_FAILED', '读取任务状态失败');
    }
  }

  async listTasks({ projectId: requestedProjectId }) {
    const id = projectId(requestedProjectId);
    try {
      const result = typeof this.bridge?.listProjectTasks === 'function'
        ? envelopeData(await this.bridge.listProjectTasks({ projectId: id }), taskListDto, 'listProjectTasks')
        : await this.requestJson(
          `/api/projects/${encodeURIComponent(id)}/tasks`,
          { method: 'GET' },
          taskListDto,
          'listProjectTasks'
        );
      if (result.tasks.some((task) => task.projectId !== id)) fail('TASK_MISMATCH', '任务列表包含其他项目');
      return result;
    } catch (error) {
      throw asTransportError(error, 'LIST_TASKS_FAILED', '读取任务列表失败');
    }
  }

  async pauseTask({ projectId: requestedProjectId, taskId: requestedTaskId }) {
    const id = projectId(requestedProjectId);
    const requested = taskId(requestedTaskId);
    try {
      const result = typeof this.bridge?.pauseProjectTask === 'function'
        ? envelopeData(await this.bridge.pauseProjectTask({ projectId: id, taskId: requested }), taskDto, 'pauseProjectTask')
        : await this.requestJson(
          `/api/projects/${encodeURIComponent(id)}/tasks/${encodeURIComponent(requested)}`,
          { method: 'DELETE' },
          taskDto,
          'pauseProjectTask'
        );
      if (result.projectId !== id || result.taskId !== requested) fail('TASK_MISMATCH', '暂停结果与请求任务不一致');
      return result;
    } catch (error) {
      throw asTransportError(error, 'PAUSE_TASK_FAILED', '暂停任务失败');
    }
  }

  async requestJson(pathname, init, validator, label) {
    if (typeof this.fetchImpl !== 'function') fail('CAPABILITY_UNAVAILABLE', '桌面接口与本地服务均不可用');
    const headers = { accept: 'application/json', ...(init.headers || {}) };
    if (typeof init.body === 'string') headers['content-type'] = 'application/json';
    let response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${pathname}`, { ...init, headers });
    } catch (error) {
      fail('NETWORK_ERROR', `${label} 请求失败`, error);
    }
    let payload;
    try {
      payload = await response.json();
    } catch (error) {
      fail('INVALID_RESPONSE', `${label} 未返回有效 JSON`, error);
    }
    if (!response.ok) {
      fail(
        payload?.error?.code || 'HTTP_ERROR',
        payload?.error?.message || `${label} 请求失败`,
        { details: payload?.error?.details ?? null }
      );
    }
    return envelopeData(payload, validator, label);
  }
}
