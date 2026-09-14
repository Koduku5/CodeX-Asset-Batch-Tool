import {
  BATCH_ID, count, exactKeys, fail, projectId, requestedId, responseId,
  validatePoolConfig, validateRevisionBatchList, validateRevisionBatchStatus
} from './gallery-adapter-contracts.mjs';
import { validateDerivationBatch } from './gallery-derivation-batch-contract.mjs';

const NO_ABORT_SIGNAL = /** @type {AbortSignal | undefined} */ (undefined);

export class GalleryRevisionAdapterBase {
  async listDerivationBatches({ projectId: requestedProjectId, signal = NO_ABORT_SIGNAL }) {
    const id = projectId(requestedProjectId);
    return this.request(`/api/projects/${encodeURIComponent(id)}/gallery/derivation-batches`, { method: 'GET', signal }, (value) => {
      if (value?.version !== 1 || value.projectId !== id || !Array.isArray(value.batches)) fail('INVALID_RESPONSE', '衍生批次列表无效');
      const batches = value.batches.map(validateDerivationBatch);
      if (batches.some((batch) => batch.projectId !== id)) fail('PROJECT_MISMATCH', '衍生批次不属于当前项目');
      return { ...value, batches };
    }, '读取衍生批次');
  }

  async createDerivationBatch({ projectId: requestedProjectId, ...input }) {
    const id = projectId(requestedProjectId);
    const result = await this.request(`/api/projects/${encodeURIComponent(id)}/gallery/derivation-batches`,
      { method: 'POST', body: JSON.stringify(input), retryNetwork: true }, validateDerivationBatch, '启动衍生批次');
    if (result.projectId !== id || result.batchId !== `rev-batch-${input.requestId}` || result.total !== input.items.length) fail('PROJECT_MISMATCH', '衍生批次与请求不一致');
    return result;
  }

  async controlDerivationBatch({ projectId: requestedProjectId, batchId, action }) {
    const id = projectId(requestedProjectId);
    requestedId(batchId, '衍生批次', 'INVALID_DERIVATION', BATCH_ID);
    if (!['pause', 'resume', 'cancel', 'retry'].includes(action)) fail('INVALID_DERIVATION', '衍生批次操作无效');
    const result = await this.request(`/api/projects/${encodeURIComponent(id)}/gallery/derivation-batches/${batchId}/${action}`,
      { method: 'POST' }, validateDerivationBatch, '更新衍生批次');
    if (result.projectId !== id || result.batchId !== batchId) fail('PROJECT_MISMATCH', '衍生批次与请求不一致');
    return result;
  }
  async getGalleryPoolConfig({ projectId: requestedProjectId }) {
    const id = projectId(requestedProjectId);
    return this.request(`/api/projects/${encodeURIComponent(id)}/gallery/pool-config`, { method: 'GET' }, validatePoolConfig, '读取图库任务并发配置');
  }

  async updateGalleryPoolConfig({ projectId: requestedProjectId, concurrency }) {
    const id = projectId(requestedProjectId);
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 4) {
      fail('INVALID_GALLERY_CONCURRENCY', '图库任务并发必须为 1 至 4');
    }
    return this.request(`/api/projects/${encodeURIComponent(id)}/gallery/pool-config`,
      { method: 'PUT', body: JSON.stringify({ concurrency }) }, validatePoolConfig, '保存图库任务并发配置');
  }

  async listRevisionBatches({ projectId: requestedProjectId, signal = NO_ABORT_SIGNAL }) {
    const id = projectId(requestedProjectId);
    const result = await this.request(
      `/api/projects/${encodeURIComponent(id)}/gallery/revisions`,
      { method: 'GET', signal },
      validateRevisionBatchList,
      '读取返修批次'
    );
    if (result.projectId !== id || result.batches.some((batch) => batch.projectId !== id)) {
      fail('PROJECT_MISMATCH', '返修批次列表不属于当前项目');
    }
    return result;
  }

  async getRevisionBatch({ projectId: requestedProjectId, batchId: requestedBatchId }) {
    const id = projectId(requestedProjectId);
    const batchId = requestedId(requestedBatchId, '返修批次编号', 'INVALID_REVISION', BATCH_ID);
    const result = await this.request(
      `/api/projects/${encodeURIComponent(id)}/gallery/revisions/${encodeURIComponent(batchId)}`,
      { method: 'GET' },
      validateRevisionBatchStatus,
      '读取返修批次状态'
    );
    if (result.projectId !== id || result.batchId !== batchId) {
      fail('PROJECT_MISMATCH', '返修批次状态与请求不一致');
    }
    return result;
  }

  async retryRevisionPreparation({ projectId: requestedProjectId, batchId: requestedBatchId }) {
    const id = projectId(requestedProjectId);
    const batchId = requestedId(requestedBatchId, '返修批次编号', 'INVALID_REVISION', BATCH_ID);
    const result = await this.request(
      `/api/projects/${encodeURIComponent(id)}/gallery/revisions/${encodeURIComponent(batchId)}/preparation-retry`,
      { method: 'POST' },
      (value) => {
        if (!exactKeys(value, ['version', 'projectId', 'batchId', 'restarted'])
          || value.version !== 1 || projectId(value.projectId) !== id
          || responseId(value.batchId, 'batchId', BATCH_ID) !== batchId) {
          fail('INVALID_RESPONSE', 'Prompt 重绘重新准备回执无效');
        }
        return Object.freeze({ ...value, restarted: count(value.restarted, 'restarted') });
      },
      '重新准备 Prompt 重绘'
    );
    if (result.restarted < 1) fail('INVALID_RESPONSE', 'Prompt 重绘没有重新准备任何项目');
    return result;
  }
}
