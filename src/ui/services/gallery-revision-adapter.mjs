import {
  GALLERY_REQUEST_ID_PATTERN,
  MAX_GALLERY_IMAGE_BATCH_ITEMS
} from '../../shared/gallery-batch-contract.mjs';
import {
  BATCH_ID, DERIVATION_PRESET_ID, IMAGE_GROUP_ID, IMAGE_ID, count, exactKeys, fail, projectId, requestedId, responseId,
  validateDerivationPresetList, validateDerivationReceipt, validatePoolConfig,
  validateDerivedGroupRevisionReceipt, validateRevisionBatchList, validateRevisionBatchStatus,
  validateRevisionReceipt, validateRevisionReference
} from './gallery-adapter-contracts.mjs';
import { validateDerivationBatch } from './gallery-derivation-batch-contract.mjs';
import { validateRevisionHistory } from './gallery-revision-history-contract.mjs';

const NO_ABORT_SIGNAL = /** @type {AbortSignal | undefined} */ (undefined);

export const createGalleryRevisionOperations = ({ request, referenceResourceUrl }) => Object.freeze({
  async listRevisionHistory({
    projectId: requestedProjectId,
    types,
    query = '',
    offset = 0,
    limit = 48,
    expectedGeneration = /** @type {string | null} */ (null),
    signal = NO_ABORT_SIGNAL
  }) {
    const id = projectId(requestedProjectId);
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit)
      || limit < 1 || limit > 100
      || (expectedGeneration !== null && !/^[a-f0-9]{64}$/u.test(expectedGeneration))
      || (offset > 0 && expectedGeneration === null)) {
      fail('INVALID_GALLERY_PAGE', '返修历史分页条件无效');
    }
    const search = new URLSearchParams({
      query,
      offset: String(offset),
      limit: String(limit),
      ...(types ? { types: types.join(',') } : {}),
      ...(expectedGeneration ? { generation: expectedGeneration } : {})
    });
    const result = await request(`/api/projects/${encodeURIComponent(id)}/gallery/revision-history?${search}`, { method: 'GET', signal }, validateRevisionHistory, '读取返修历史');
    if (result.projectId !== id || result.page.offset !== offset || result.page.limit !== limit
      || (expectedGeneration && result.generation !== expectedGeneration)) {
      fail('PROJECT_MISMATCH', '返修历史与请求不一致');
    }
    return result;
  },

  async listDerivationPresets({ projectId: requestedProjectId, signal = NO_ABORT_SIGNAL }) {
    const id = projectId(requestedProjectId);
    return request(
      `/api/projects/${encodeURIComponent(id)}/gallery/derivation-presets`,
      { method: 'GET', signal },
      validateDerivationPresetList,
      '读取图片衍生预设'
    );
  },

  /** @param {Parameters<import("../features/gallery/gallery-types").GalleryAdapterLike["createDerivation"]>[0]} input */
  async createDerivation({
    projectId: requestedProjectId,
    imageIds: requestedImageIds,
    presetId: requestedPresetId,
    requestId: requestedRequestId,
    instruction,
    parameters,
    target: derivationTarget
  }) {
    const id = projectId(requestedProjectId);
    if (!Array.isArray(requestedImageIds) || requestedImageIds.length < 1
      || requestedImageIds.length > MAX_GALLERY_IMAGE_BATCH_ITEMS) {
      fail('INVALID_DERIVATION', `请选择 1 至 ${MAX_GALLERY_IMAGE_BATCH_ITEMS} 张角色图片`);
    }
    const imageIds = requestedImageIds.map((imageId, index) => (
      requestedId(imageId, `图片编号 ${index + 1}`, 'INVALID_DERIVATION', IMAGE_ID)
    ));
    if (new Set(imageIds).size !== imageIds.length) fail('INVALID_DERIVATION', '角色图片不得重复');
    const presetId = requestedPresetId == null ? null : requestedId(
      requestedPresetId,
      '衍生预设编号',
      'INVALID_DERIVATION',
      DERIVATION_PRESET_ID
    );
    const requestId = requestedId(
      requestedRequestId,
      '衍生请求编号',
      'INVALID_DERIVATION',
      GALLERY_REQUEST_ID_PATTERN
    );
    const receipt = await request(
      `/api/projects/${encodeURIComponent(id)}/gallery/derivations`,
      {
        method: 'POST',
        body: JSON.stringify({ imageIds, presetId, requestId, ...(derivationTarget ? { target: derivationTarget } : {}), ...(instruction === undefined ? {} : { instruction }), ...(parameters === undefined ? {} : { parameters }) }),
        retryNetwork: true
      },
      validateDerivationReceipt,
      '创建衍生任务'
    );
    if (receipt.projectId !== id
      || receipt.sourceImageIds.length !== imageIds.length
      || receipt.sourceImageIds.some((imageId, index) => imageId !== imageIds[index])
      || receipt.targets.some((target, index) => (
        target.sourceImageId !== imageIds[index]
        || target.imageId !== receipt.imageIds[index]
        || target.purpose !== (receipt.preset?.outputPurpose ?? (derivationTarget ? 'primary' : 'supplementary'))
      ))
      || (receipt.preset?.id ?? null) !== presetId) {
      fail('PROJECT_MISMATCH', '衍生任务回执与请求不一致');
    }
    return receipt;
  },

  async createRevision({
    projectId: requestedProjectId, imageIds: requestedImageIds, instruction,
    mode = 'image_edit', referenceIds = /** @type {string[]} */ ([]),
    requestId: requestedRequestId
  }) {
    const id = projectId(requestedProjectId);
    if (!Array.isArray(requestedImageIds) || requestedImageIds.length === 0
      || requestedImageIds.length > MAX_GALLERY_IMAGE_BATCH_ITEMS) {
      fail('INVALID_REVISION', `请选择 1 至 ${MAX_GALLERY_IMAGE_BATCH_ITEMS} 张需要返修的图片`);
    }
    const imageIds = requestedImageIds.map((item) => requestedId(item, '图片编号', 'INVALID_REVISION', IMAGE_ID));
    if (new Set(imageIds).size !== imageIds.length) fail('INVALID_REVISION', '返修图片不得重复');
    if (typeof instruction !== 'string' || !instruction.trim() || instruction.length > 4000 || instruction.includes('\0')) {
      fail('INVALID_REVISION', '请输入不超过 4000 字的返修意见');
    }
    if (!['image_edit', 'prompt_redraw'].includes(mode)
      || !Array.isArray(referenceIds) || referenceIds.length > 4
      || new Set(referenceIds).size !== referenceIds.length
      || referenceIds.some((imageId) => !IMAGE_ID.test(imageId))) {
      fail('INVALID_REVISION', '返修模式或补充参考图无效');
    }
    if (mode !== 'prompt_redraw' && referenceIds.length) {
      fail('INVALID_REVISION', '只有按 Prompt 重绘可以使用补充参考图');
    }
    const requestId = requestedId(
      requestedRequestId,
      '返修请求编号',
      'INVALID_REVISION',
      GALLERY_REQUEST_ID_PATTERN
    );
    const receipt = await request(
      `/api/projects/${encodeURIComponent(id)}/gallery/revisions`,
      {
        method: 'POST',
        body: JSON.stringify({
          imageIds,
          instruction: instruction.trim(),
          requestId,
          ...(mode === 'prompt_redraw' ? { mode, referenceIds } : {})
        }),
        retryNetwork: true
      },
      validateRevisionReceipt,
      '创建返修批次'
    );
    if (receipt.projectId !== id || receipt.imageIds.length !== imageIds.length) {
      fail('PROJECT_MISMATCH', '返修批次回执与请求不一致');
    }
    return receipt;
  },

  async createDerivedGroupRevision({
    projectId: requestedProjectId,
    groupId: requestedGroupId,
    imageId: requestedImageId,
    instruction,
    requestId: requestedRequestId
  }) {
    const id = projectId(requestedProjectId);
    const groupId = requestedId(
      requestedGroupId, '图片组编号', 'INVALID_REVISION', IMAGE_GROUP_ID
    );
    const imageId = requestedId(requestedImageId, '图片编号', 'INVALID_REVISION', IMAGE_ID);
    if (typeof instruction !== 'string' || !instruction.trim()
      || instruction.length > 4000 || instruction.includes('\0')) {
      fail('INVALID_REVISION', '请输入不超过 4000 字的返修意见');
    }
    const requestId = requestedId(
      requestedRequestId, '返修请求编号', 'INVALID_REVISION', /^[a-f0-9]{32}$/u
    );
    const receipt = await request(
      `/api/projects/${encodeURIComponent(id)}/gallery/groups/${encodeURIComponent(groupId)}/revisions`,
      {
        method: 'POST',
        body: JSON.stringify({ imageId, instruction: instruction.trim(), requestId }),
        retryNetwork: true
      },
      validateDerivedGroupRevisionReceipt,
      '创建衍生图组返修批次'
    );
    if (receipt.projectId !== id || receipt.groupId !== groupId
      || receipt.sourceImageId !== imageId) {
      fail('PROJECT_MISMATCH', '衍生图组返修回执与请求不一致');
    }
    return receipt;
  },

  async uploadRevisionReference({ projectId: requestedProjectId, file }) {
    const id = projectId(requestedProjectId);
    if (!(file instanceof Blob) || typeof file.name !== 'string' || !file.name) {
      fail('INVALID_REVISION_REFERENCE', '请选择图库返修参考图片');
    }
    return request(
      `/api/projects/${encodeURIComponent(id)}/gallery/revision-references`,
      {
        method: 'PUT',
        headers: { 'content-type': 'application/octet-stream', 'x-ka-filename': encodeURIComponent(file.name) },
        body: file
      },
      validateRevisionReference,
      '上传图库返修参考图'
    );
  },

  revisionReferenceContentUrl({ projectId: requestedProjectId, referenceId }) {
    const id = projectId(requestedProjectId);
    const ref = requestedId(referenceId, '图库返修参考图编号', 'INVALID_REVISION_REFERENCE', IMAGE_ID);
    return referenceResourceUrl(`/api/projects/${encodeURIComponent(id)}/gallery/revision-references/${encodeURIComponent(ref)}/content`);
  },

  async listDerivationBatches({ projectId: requestedProjectId, signal = NO_ABORT_SIGNAL }) {
    const id = projectId(requestedProjectId);
    return request(`/api/projects/${encodeURIComponent(id)}/gallery/derivation-batches`, { method: 'GET', signal }, (value) => {
      if (value?.version !== 1 || value.projectId !== id || !Array.isArray(value.batches)) fail('INVALID_RESPONSE', '衍生批次列表无效');
      const batches = value.batches.map(validateDerivationBatch);
      if (batches.some((batch) => batch.projectId !== id)) fail('PROJECT_MISMATCH', '衍生批次不属于当前项目');
      return { ...value, batches };
    }, '读取衍生批次');
  },

  async createDerivationBatch({ projectId: requestedProjectId, ...input }) {
    const id = projectId(requestedProjectId);
    const result = await request(`/api/projects/${encodeURIComponent(id)}/gallery/derivation-batches`,
      { method: 'POST', body: JSON.stringify(input), retryNetwork: true }, validateDerivationBatch, '启动衍生批次');
    if (result.projectId !== id || result.batchId !== `rev-batch-${input.requestId}` || result.total !== input.items.length) fail('PROJECT_MISMATCH', '衍生批次与请求不一致');
    return result;
  },

  async controlDerivationBatch({ projectId: requestedProjectId, batchId, action }) {
    const id = projectId(requestedProjectId);
    requestedId(batchId, '衍生批次', 'INVALID_DERIVATION', BATCH_ID);
    if (!['pause', 'resume', 'cancel', 'retry'].includes(action)) fail('INVALID_DERIVATION', '衍生批次操作无效');
    const result = await request(`/api/projects/${encodeURIComponent(id)}/gallery/derivation-batches/${batchId}/${action}`,
      { method: 'POST' }, validateDerivationBatch, '更新衍生批次');
    if (result.projectId !== id || result.batchId !== batchId) fail('PROJECT_MISMATCH', '衍生批次与请求不一致');
    return result;
  },
  async getGalleryPoolConfig({ projectId: requestedProjectId }) {
    const id = projectId(requestedProjectId);
    return request(`/api/projects/${encodeURIComponent(id)}/gallery/pool-config`, { method: 'GET' }, validatePoolConfig, '读取图库任务并发配置');
  },

  async updateGalleryPoolConfig({ projectId: requestedProjectId, concurrency }) {
    const id = projectId(requestedProjectId);
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 4) {
      fail('INVALID_GALLERY_CONCURRENCY', '图库任务并发必须为 1 至 4');
    }
    return request(`/api/projects/${encodeURIComponent(id)}/gallery/pool-config`,
      { method: 'PUT', body: JSON.stringify({ concurrency }) }, validatePoolConfig, '保存图库任务并发配置');
  },

  async listRevisionBatches({ projectId: requestedProjectId, signal = NO_ABORT_SIGNAL }) {
    const id = projectId(requestedProjectId);
    const result = await request(
      `/api/projects/${encodeURIComponent(id)}/gallery/revisions`,
      { method: 'GET', signal },
      validateRevisionBatchList,
      '读取返修批次'
    );
    if (result.projectId !== id || result.batches.some((batch) => batch.projectId !== id)) {
      fail('PROJECT_MISMATCH', '返修批次列表不属于当前项目');
    }
    return result;
  },

  async getRevisionBatch({ projectId: requestedProjectId, batchId: requestedBatchId }) {
    const id = projectId(requestedProjectId);
    const batchId = requestedId(requestedBatchId, '返修批次编号', 'INVALID_REVISION', BATCH_ID);
    const result = await request(
      `/api/projects/${encodeURIComponent(id)}/gallery/revisions/${encodeURIComponent(batchId)}`,
      { method: 'GET' },
      validateRevisionBatchStatus,
      '读取返修批次状态'
    );
    if (result.projectId !== id || result.batchId !== batchId) {
      fail('PROJECT_MISMATCH', '返修批次状态与请求不一致');
    }
    return result;
  },

  async retryRevisionPreparation({ projectId: requestedProjectId, batchId: requestedBatchId }) {
    const id = projectId(requestedProjectId);
    const batchId = requestedId(requestedBatchId, '返修批次编号', 'INVALID_REVISION', BATCH_ID);
    const result = await request(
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
});
