const WORKBOOK_ASSET_TYPES = new Set(['characters', 'creatures', 'extras', 'scenes', 'props']);

export const prepareWorkbookTaskRequest = ({ projectId, action, workbookEpisodeStart = null,
  workbookEpisodeEnd = null, workbookAssetTypes = [] }, fail) => {
  workbookEpisodeStart ??= null; workbookEpisodeEnd ??= null; workbookAssetTypes ??= [];
  if (!Array.isArray(workbookAssetTypes)
    || workbookAssetTypes.some(item => !WORKBOOK_ASSET_TYPES.has(item))
    || new Set(workbookAssetTypes).size !== workbookAssetTypes.length) {
    fail('INVALID_WORKBOOK_SCOPE', '资产表类型范围无效');
  }
  const scoped = action === 'build-scoped-workbook';
  if (scoped) {
    if (!Number.isInteger(workbookEpisodeStart) || !Number.isInteger(workbookEpisodeEnd)
      || workbookEpisodeStart < 1 || workbookEpisodeEnd > 10000
      || workbookEpisodeStart > workbookEpisodeEnd || !workbookAssetTypes.length) {
      fail('INVALID_WORKBOOK_SCOPE', '局部资产表必须指定有效的闭区间集数和至少一种资产类型');
    }
  } else if (workbookEpisodeStart !== null || workbookEpisodeEnd !== null || workbookAssetTypes.length) {
    fail('INVALID_TASK_INPUT', '只有局部资产表任务可以指定集数和资产类型');
  }
  const requestBody = scoped ? { action, workbookEpisodeStart, workbookEpisodeEnd, workbookAssetTypes } : { action };
  return { taskInput: { projectId, ...requestBody }, requestBody };
};

const workbookInput = (file, fail, maximumBytes) => {
  if (!file || typeof file !== 'object') {
    fail('INVALID_EXTERNAL_ASSET_WORKBOOK', '请选择 XLSX 资产表');
  }
  const filename = String(file.name || '');
  if (!filename || filename.length > 180 || /[\\/\u0000-\u001f\u007f]/u.test(filename)
    || !/\.xlsx$/iu.test(filename)) {
    fail('INVALID_EXTERNAL_ASSET_WORKBOOK', '只允许导入文件名安全的 XLSX 资产表');
  }
  if (!Number.isSafeInteger(file.size) || file.size <= 0 || file.size > maximumBytes) {
    fail('INVALID_EXTERNAL_ASSET_WORKBOOK', '资产表必须非空且不超过 50 MiB');
  }
  return { filename, file };
};

const commonQueueReceipt = (value, field, label, dependencies) => {
  const { exactKeys, fail, isRecord, projectId, shortText } = dependencies;
  exactKeys(value, ['projectId', field], [], label);
  if (!isRecord(value[field])) fail('INVALID_RESPONSE', '资产表处理结果无效');
  exactKeys(value[field], field === 'registration'
    ? ['filename', 'sha256', 'registeredAt', 'assetCount']
    : ['filename', 'sha256', 'assetCount'], [], `${label}.${field}`);
  const filename = shortText(value[field].filename, '资产表文件名', 180);
  if (!/\.xlsx$/iu.test(filename) || /[\\/]/u.test(filename)) {
    fail('INVALID_RESPONSE', '资产表文件名无效');
  }
  if (!/^[a-f0-9]{64}$/u.test(value[field].sha256)) {
    fail('INVALID_RESPONSE', '资产表指纹无效');
  }
  if (!Number.isSafeInteger(value[field].assetCount)
    || value[field].assetCount < 1 || value[field].assetCount > 50_000) {
    fail('INVALID_RESPONSE', '资产表资产数量无效');
  }
  return { projectId: projectId(value.projectId), value: value[field] };
};

export const createProjectControlAssetTableClient = (dependencies) => {
  const { asTransportError, fail, maximumBytes, projectId, timestamp } = dependencies;
  const registrationDto = (value) => {
    const result = commonQueueReceipt(
      value, 'registration', 'externalAssetRegistration', dependencies
    );
    timestamp(result.value.registeredAt, '资产表注册时间');
    return Object.freeze({
      projectId: result.projectId,
      registration: Object.freeze({ ...result.value })
    });
  };
  const upload = async ({ client, requestedProjectId, file }) => {
    const id = projectId(requestedProjectId);
    const source = workbookInput(file, fail, maximumBytes);
    try {
      const result = await client.requestJson(
        `/api/projects/${encodeURIComponent(id)}/asset-queue-registration`,
        {
          method: 'PUT',
          headers: {
            'content-type': source.file.type
              || 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            'x-ka-filename': encodeURIComponent(source.filename)
          },
          body: source.file
        },
        registrationDto,
        'registerExternalAssetWorkbook'
      );
      if (result.projectId !== id) {
        fail('PROJECT_MISMATCH', '资产表注册结果不属于请求项目');
      }
      return result;
    } catch (error) {
      throw asTransportError(
        error,
        'REGISTER_EXTERNAL_ASSET_WORKBOOK_FAILED',
        '注册资产表失败'
      );
    }
  };
  return Object.freeze({
    register: (client, input) => upload({
      client, requestedProjectId: input.projectId, file: input.file
    })
  });
};
