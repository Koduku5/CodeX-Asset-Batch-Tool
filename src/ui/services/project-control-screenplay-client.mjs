const screenplayInput = (file, fail, maximumBytes) => {
  if (!file || typeof file !== 'object') fail('INVALID_SCREENPLAY', '请选择剧本文件');
  const filename = String(file.name || '');
  if (!filename || filename.length > 180 || /[\\/\u0000-\u001f\u007f]/u.test(filename)
    || !/\.(?:txt|md|docx)$/iu.test(filename)) {
    fail('INVALID_SCREENPLAY', '只允许导入文件名安全的 TXT、Markdown 或 DOCX 剧本');
  }
  if (!Number.isSafeInteger(file.size) || file.size <= 0 || file.size > maximumBytes) {
    fail('INVALID_SCREENPLAY', '剧本必须非空且不超过 200 MiB');
  }
  return { filename, file };
};

const PIPELINE_COMMANDS = Object.freeze({
  status: Object.freeze({ suffix: '', method: 'GET', label: '读取剧本流水线状态' }),
  start: Object.freeze({ suffix: '/start', method: 'POST', label: '启动剧本流水线' }),
  schedule: Object.freeze({ suffix: '/schedule', method: 'POST', label: '运行候选提取与逐块归并' }),
  pause: Object.freeze({ suffix: '/pause', method: 'POST', label: '暂停剧本流水线' }),
  continue: Object.freeze({ suffix: '/continue', method: 'POST', label: '继续剧本流水线' }),
  restart: Object.freeze({ suffix: '/restart', method: 'POST', label: '放弃本次结果并从头开始' }),
  retryMerge: Object.freeze({ suffix: '/retry-merge', method: 'POST', label: '重试已阻塞归并' }),
  retryExtraction: Object.freeze({ suffix: '/retry-extraction', method: 'POST', label: '继续重试失败的候选提取' }),
  cancel: Object.freeze({ suffix: '', method: 'DELETE', label: '取消剧本流水线' }),
  recover: Object.freeze({ suffix: '/recover', method: 'POST', label: '恢复剧本流水线' }),
  review: Object.freeze({ suffix: '/review', method: 'POST', label: '读取人工审核' }),
  reviewCommand: Object.freeze({ suffix: '/review/command', method: 'POST', label: '提交人工审核修改' }),
  reviewUndo: Object.freeze({ suffix: '/review/undo', method: 'POST', label: '撤销人工审核修改' }),
  reviewSeal: Object.freeze({ suffix: '/review/seal', method: 'POST', label: '确认人工审核结果' }),
  world: Object.freeze({ suffix: '/world-overview', method: 'POST', label: '生成世界观总览' }),
  notes: Object.freeze({ suffix: '/production-notes', method: 'POST', label: '生成制作说明' }),
  excel: Object.freeze({ suffix: '/excel', method: 'POST', label: '生成最终 Excel' }),
  finish: Object.freeze({ suffix: '/finish', method: 'POST', label: '一键完成剧本资产交付' })
});

export const createProjectControlScreenplayClient = (dependencies) => {
  const {
    asTransportError, displayNameInput, envelopeData, exactKeys, fail, isRecord,
    maximumBytes, projectDto, projectId, shortText
  } = dependencies;
  const pipelineDto = (value) => {
    if (!isRecord(value)) fail('INVALID_RESPONSE', '剧本流水线响应必须是对象');
    return Object.freeze(structuredClone(value));
  };
  const uploadDto = (value) => {
    exactKeys(value, ['projectId', 'filename', 'size'], [], 'screenplay');
    const filename = shortText(value.filename, 'filename', 180);
    if (!/\.(?:txt|md|docx)$/iu.test(filename) || /[\\/]/u.test(filename)) {
      fail('INVALID_RESPONSE', '剧本文件名无效');
    }
    if (!Number.isSafeInteger(value.size) || value.size <= 0 || value.size > maximumBytes) {
      fail('INVALID_RESPONSE', '剧本大小无效');
    }
    return Object.freeze({ projectId: projectId(value.projectId), filename, size: value.size });
  };
  const create = async (client, { displayName, file }) => {
    const normalizedName = displayNameInput(displayName);
    const source = screenplayInput(file, fail, maximumBytes);
    try {
      if (typeof client.bridge?.createProjectFromScreenplay === 'function') {
        return envelopeData(
          await client.bridge.createProjectFromScreenplay({
            displayName: normalizedName, file: source.file
          }),
          projectDto,
          'createProjectFromScreenplay'
        );
      }
      return client.requestJson(
        '/api/projects/from-screenplay',
        {
          method: 'POST',
          headers: {
            'content-type': source.file.type || 'application/octet-stream',
            'x-ka-filename': encodeURIComponent(source.filename),
            'x-ka-display-name': encodeURIComponent(normalizedName)
          },
          body: source.file
        },
        projectDto,
        'createProjectFromScreenplay'
      );
    } catch (error) {
      throw asTransportError(error, 'CREATE_SCREENPLAY_PROJECT_FAILED', '导入剧本并新建项目失败');
    }
  };
  const upload = async (client, { projectId: requestedProjectId, file, overwrite = false }) => {
    const id = projectId(requestedProjectId);
    const source = screenplayInput(file, fail, maximumBytes);
    if (typeof overwrite !== 'boolean') fail('INVALID_OVERWRITE', 'overwrite 必须是布尔值');
    try {
      if (typeof client.bridge?.uploadScreenplay === 'function') {
        const result = envelopeData(
          await client.bridge.uploadScreenplay({ projectId: id, file: source.file, overwrite }),
          uploadDto,
          'uploadScreenplay'
        );
        if (result.projectId !== id) fail('PROJECT_MISMATCH', '上传结果不属于请求项目');
        return result;
      }
      const result = await client.requestJson(
        `/api/projects/${encodeURIComponent(id)}/screenplay`,
        {
          method: 'PUT',
          headers: {
            'content-type': source.file.type || 'application/octet-stream',
            'x-ka-filename': encodeURIComponent(source.filename),
            'x-ka-overwrite': overwrite ? 'true' : 'false'
          },
          body: source.file
        },
        uploadDto,
        'uploadScreenplay'
      );
      if (result.projectId !== id) fail('PROJECT_MISMATCH', '上传结果不属于请求项目');
      return result;
    } catch (error) {
      throw asTransportError(error, 'UPLOAD_SCREENPLAY_FAILED', '导入剧本失败');
    }
  };
  const pipeline = async (client, command, input) => {
    const spec = PIPELINE_COMMANDS[command];
    if (!spec) throw new TypeError(`unknown screenplay command: ${command}`);
    const id = projectId(input.projectId);
    const body = Object.fromEntries(Object.entries(input).flatMap(([key, value]) => {
      if (key === 'projectId') return [];
      if (key === 'operationId') return [[key, shortText(value, key, 512)]];
      return [[key, value]];
    }));
    try {
      const result = await client.requestJson(
        `/api/projects/${encodeURIComponent(id)}/screenplay-pipeline${spec.suffix}`,
        {
          method: spec.method,
          ...(Object.keys(body).length ? { body: JSON.stringify(body) } : {})
        },
        pipelineDto,
        spec.label
      );
      if (typeof result.projectId === 'string' && result.projectId !== id) {
        fail('PROJECT_MISMATCH', '剧本流水线响应不属于请求项目');
      }
      return result;
    } catch (error) {
      throw asTransportError(error, 'SCREENPLAY_PIPELINE_REQUEST_FAILED', `${spec.label}失败`);
    }
  };
  return Object.freeze({ create, upload, pipeline });
};
