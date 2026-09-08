import { createHash } from 'node:crypto';
import { normalizeCanvasBaseUrl, createIntinifyCanvasService } from './intinify-canvas-service.mjs';
import { validatePngBytes } from '../../engine/scripts/lib/pipeline-runtime/image-validation.mjs';

export class GalleryApiExecutionError extends Error {
  constructor(code, message, status = 409) { super(message); this.code = code; this.status = status; }
}
const fail = (code, message, status) => { throw new GalleryApiExecutionError(code, message, status); };
export const createGalleryApiClient = ({ fetchImpl = globalThis.fetch, requestTimeoutMs = 120_000,
  pollIntervalMs = 3000, maxPolls = 320, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) => {
  const fetchBytes = async (url, init, maximum) => {
    const response = await fetchImpl(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(requestTimeoutMs) });
    if (Number(response.headers.get('content-length')) > maximum) fail('API_RESPONSE_TOO_LARGE', 'API 响应超过大小限制');
    const chunks = []; let size = 0;
    for await (const chunk of response.body ?? []) {
      size += chunk.length;
      if (size > maximum) { fail('API_RESPONSE_TOO_LARGE', 'API 响应超过大小限制'); }
      chunks.push(chunk);
    }
    return { response, bytes: Buffer.concat(chunks) };
  };
  const request = async (session, method, path, body, multipart = false) => {
    const headers = { accept: 'application/json', authorization: `Bearer ${session.token}` };
    if (body && !multipart) headers['content-type'] = 'application/json';
    const { response, bytes } = await fetchBytes(`${session.baseUrl}/api/v1${path}`,
      { method, headers, ...(body ? { body: multipart ? body : JSON.stringify(body) } : {}) }, 8 * 1024 * 1024);
    if (!response.ok) fail(response.status === 401 ? 'API_RECONNECT_REQUIRED' : 'API_REMOTE_FAILED',
      response.status === 401 ? '请在监听配置中重新连接同一 API 账号后继续' : `API 请求失败（HTTP ${response.status}）`, response.status);
    let value; try { value = JSON.parse(bytes.toString('utf8')); } catch { fail('API_RESPONSE_INVALID', 'API 返回了无效 JSON'); }
    return { status: response.status, value };
  };
  const connect = async ({ baseUrl, username, password }) => {
    let session;
    const catalog = await createIntinifyCanvasService({ fetchImpl, onAuthenticated: (value) => { session = value; } })
      .loadCatalog({ baseUrl, username, password });
    return { catalog, session };
  };
  const execute = async ({ session, snapshot, executionId, prompt, aspectRatio, reference, checkpoint = {}, saveCheckpoint, onStatus = async () => {} }) => {
    if (normalizeCanvasBaseUrl(snapshot.baseUrl) !== session.baseUrl) fail('API_CONFIGURATION_CONFLICT', 'API 连接与已冻结配置不一致');
    if (!Buffer.isBuffer(reference.bytes) || !validatePngBytes(reference.bytes)
      || reference.bytes.length > 20 * 1024 * 1024
      || createHash('sha256').update(reference.bytes).digest('hex') !== reference.sha256) fail('API_REFERENCE_INVALID', '已冻结主图内容校验失败');
    const requestId = `gallery-${createHash('sha256').update(executionId).digest('hex')}`;
    let state = { ...checkpoint };
    if (state.requestId && state.requestId !== requestId) fail('API_EXECUTION_CONFLICT', '远端任务与当前图片任务不一致');
    const save = async (changes) => { state = { ...state, ...changes }; await saveCheckpoint(state); };
    if (!state.referenceUrl) {
      const form = new FormData(); form.set('project_id', snapshot.remoteProjectId);
      form.set('file', new Blob([reference.bytes], { type: 'image/png' }), 'reference.png');
      const { value } = await request(session, 'POST', '/images/upload', form, true);
      if (typeof value.url !== 'string' || !value.url.trim()) fail('API_UPLOAD_INVALID', '上传参考图后未返回图片地址');
      await save({ referenceUrl: value.url });
    }
    if (!state.taskId) {
      // Persist submission intent before the request. An uncertain response is
      // recovered through this same request id, never a new remote generation.
      await save({ requestId, taskId: requestId, phase: 'submitting' });
      const { value } = await request(session, 'POST', '/ai/image-gen', { model_id: snapshot.modelId,
        project_id: snapshot.remoteProjectId, prompt, aspect_ratio: aspectRatio, image_size: snapshot.imageSize,
        images: [state.referenceUrl], request_id: requestId, async: true });
      if (typeof value.task_id !== 'string' || !value.task_id.trim()) fail('API_TASK_INVALID', '生图提交没有返回任务编号');
      await save({ taskId: value.task_id, phase: 'polling' });
    }
    if (!state.images) {
      for (let attempt = 0; attempt < maxPolls; attempt++) {
        let polled;
        try { polled = await request(session, 'GET', `/ai/task-result/${encodeURIComponent(state.taskId)}`); }
        catch (error) {
          if (error.status === 404 && attempt < Math.min(5, maxPolls - 1)) { await sleep(pollIntervalMs); continue; }
          throw error;
        }
        const { value } = polled;
        await onStatus({ status: value.status, queuePosition: value.queue_position ?? null });
        if (value.status === 'completed') {
          if (!Array.isArray(value.images) || !value.images.length || value.images.some((url) => typeof url !== 'string')) fail('API_RESULT_INVALID', 'API 完成任务没有返回图片');
          await save({ images: value.images, phase: 'download' }); break;
        }
        if (['failed', 'cancelled', 'expired'].includes(value.status)) fail('API_TASK_FAILED', `API 图片任务${value.status === 'failed' ? '失败' : '已终止'}`);
        if (attempt + 1 === maxPolls) fail('API_TASK_TIMEOUT', 'API 任务仍未完成，可继续检查同一远端任务');
        await sleep(pollIntervalMs);
      }
    }
    for (const raw of state.images) {
      const url = new URL(raw, session.baseUrl);
      if (url.origin !== new URL(session.baseUrl).origin || url.username || url.password) continue;
      const { response, bytes } = await fetchBytes(url.href, { method: 'GET', headers: { accept: 'image/png' } }, 20 * 1024 * 1024);
      if (!response.ok || !validatePngBytes(bytes)) continue;
      return { bytes, pngSha256: createHash('sha256').update(bytes).digest('hex'), remoteTaskId: state.taskId, modelId: snapshot.modelId };
    }
    fail('API_RESULT_INVALID', 'API 返回的图片无法校验为同服务来源的 PNG');
  };
  return { connect, execute };
};
