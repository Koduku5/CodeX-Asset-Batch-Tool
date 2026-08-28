import {
  BATCH_ID, count, exactKeys, fail, projectId, requestedId, responseId,
  validatePoolConfig, validateRevisionBatchList, validateRevisionBatchStatus
} from './gallery-adapter-contracts.mjs';

export class GalleryRevisionAdapterBase {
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

  async listRevisionBatches({ projectId: requestedProjectId }) {
    const id = projectId(requestedProjectId);
    const result = await this.request(
      `/api/projects/${encodeURIComponent(id)}/gallery/revisions`,
      { method: 'GET' },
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
