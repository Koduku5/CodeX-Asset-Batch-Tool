export const createGalleryPageValidators = ({
  exactKeys,
  validateAsset,
  validateVersion,
  count,
  fail,
  projectId,
  boundedText,
  responseId
}) => {
  const pageValues = (value, itemCount, label) => {
    const offset = count(value.offset, `${label}.offset`);
    const limit = count(value.limit, `${label}.limit`);
    const total = count(value.total, `${label}.total`);
    const nextOffset = value.nextOffset === null ? null : count(value.nextOffset, `${label}.nextOffset`);
    if (limit < 1 || limit > 100 || offset > total || itemCount > limit
      || (nextOffset !== null && (nextOffset <= offset || nextOffset > total))
      || (nextOffset === null && offset + itemCount < total)) {
      fail('INVALID_RESPONSE', `${label}边界无效`);
    }
    return Object.freeze({ offset, limit, total, nextOffset });
  };

  const validatePage = (value) => {
    if (!exactKeys(value, ['version', 'projectId', 'generation', 'assets', 'page'])
      || value.version !== 2 || !Array.isArray(value.assets)
      || !exactKeys(value.page, ['offset', 'limit', 'total', 'nextOffset'])) {
      fail('INVALID_RESPONSE', '图库分页响应无效');
    }
    const assets = value.assets.map(validateAsset);
    const assetIds = new Set(assets.map((asset) => asset.assetId));
    const imageIds = new Set(assets.flatMap((asset) => asset.versions.map((version) => version.imageId)));
    if (assetIds.size !== assets.length
      || imageIds.size !== assets.reduce((total, asset) => total + asset.versions.length, 0)) {
      fail('INVALID_RESPONSE', '图库分页含有重复资产或图片编号');
    }
    return Object.freeze({
      version: 2,
      projectId: projectId(value.projectId),
      generation: responseId(value.generation, 'generation', /^[a-f0-9]{64}$/u),
      assets: Object.freeze(assets),
      page: pageValues(value.page, assets.length, '图库分页')
    });
  };

  const validateVersionPage = (value) => {
    if (!exactKeys(value, [
      'version', 'projectId', 'assetId', 'generation', 'asset', 'versions', 'page'
    ])
      || value.version !== 2 || !Array.isArray(value.versions)
      || !exactKeys(value.page, ['offset', 'limit', 'total', 'nextOffset'])) {
      fail('INVALID_RESPONSE', '图库版本分页响应无效');
    }
    const versions = value.versions.map((version, index) => validateVersion(version, `versions[${index}]`));
    const asset = validateAsset(value.asset, 0);
    const assetId = boundedText(value.assetId, 'assetId', { max: 128 });
    const generation = responseId(value.generation, 'generation', /^[a-f0-9]{64}$/u);
    if (asset.assetId !== assetId || asset.versionGeneration !== generation
      || asset.versionCount !== value.page.total) {
      fail('INVALID_RESPONSE', '图库版本分页资产摘要无效');
    }
    if (new Set(versions.map((version) => version.imageId)).size !== versions.length) {
      fail('INVALID_RESPONSE', '图库版本分页含重复图片编号');
    }
    return Object.freeze({
      version: 2,
      projectId: projectId(value.projectId),
      assetId,
      generation,
      asset,
      versions: Object.freeze(versions),
      page: pageValues(value.page, versions.length, '图库版本分页')
    });
  };
  return Object.freeze({ validatePage, validateVersionPage });
};

export const createGalleryRevisionBatchValidators = ({
  exactKeys,
  boundedText,
  enumValue,
  count,
  fail,
  projectId,
  responseId,
  batchIdPattern,
  statuses,
  reasons
}) => {
  const revisionDate = (value, label, nullable = false) => {
    if (nullable && value === null) return null;
    const result = boundedText(value, label, { max: 64 });
    if (!Number.isFinite(Date.parse(result))) fail('INVALID_RESPONSE', `${label}无效`);
    return result;
  };
  const validateRevisionBatchStatus = (value) => {
    const baseKeys = [
      'version', 'projectId', 'batchId', 'kind', 'status', 'reason', 'message', 'createdAt', 'updatedAt',
      'nextRetryAt', 'dispatchAttempts', 'canDispatch', 'canRedispatch', 'pending', 'active',
      'completed', 'failed', 'total'
    ];
    const hasPreparationRetry = Object.hasOwn(value ?? {}, 'canRetryPreparation')
      || Object.hasOwn(value ?? {}, 'preparationFailed');
    const hasConcurrency = Object.hasOwn(value ?? {}, 'concurrency');
    const isV2 = value?.version === 2;
    const v2Keys = ['lane', 'dispatchAttemptId', 'dispatchState', 'recovery'];
    const expectedKeys = [
      ...baseKeys,
      ...(hasPreparationRetry ? ['canRetryPreparation', 'preparationFailed'] : []),
      ...(hasConcurrency ? ['concurrency'] : []),
      ...(isV2 ? v2Keys : [])
    ];
    if (!exactKeys(value, expectedKeys) || ![1, 2].includes(value.version) || typeof value.canDispatch !== 'boolean'
      || typeof value.canRedispatch !== 'boolean') {
      fail('INVALID_RESPONSE', '返修批次状态无效');
    }
    const concurrency = hasConcurrency ? value.concurrency : { configured: 3, effective: 3 };
    if (!exactKeys(concurrency, ['configured', 'effective'])
      || !Number.isInteger(concurrency.configured) || concurrency.configured < 1 || concurrency.configured > 4
      || !Number.isInteger(concurrency.effective) || concurrency.effective < 1
      || concurrency.effective > concurrency.configured) {
      fail('INVALID_RESPONSE', '返修批次有效并发状态无效');
    }
    const status = enumValue(value.status, statuses, 'status');
    const kind = enumValue(value.kind, new Set(['revision', 'prompt_redraw', 'derivation']), 'kind');
    const lane = isV2
      ? enumValue(value.lane, new Set(['gallery-revision', 'gallery-derivation']), 'lane')
      : kind === 'derivation' ? 'gallery-derivation' : 'gallery-revision';
    const recovery = isV2 ? value.recovery : {
      state: 'idle', detected: 0, recovered: 0, retryQueued: 0, blocked: 0,
      attempt: 0, startedAt: null, nextRetryAt: null, message: ''
    };
    if (!exactKeys(recovery, [
      'state', 'detected', 'recovered', 'retryQueued', 'blocked', 'attempt',
      'startedAt', 'nextRetryAt', 'message'
    ])) fail('INVALID_RESPONSE', '图库恢复状态无效');
    const result = Object.freeze({
      version: 2,
      projectId: projectId(value.projectId),
      batchId: responseId(value.batchId, 'batchId', batchIdPattern),
      kind,
      lane,
      status,
      reason: enumValue(value.reason, reasons, 'reason'),
      message: boundedText(value.message, 'message', { max: 500, empty: true }),
      createdAt: revisionDate(value.createdAt, 'createdAt'),
      updatedAt: revisionDate(value.updatedAt, 'updatedAt'),
      nextRetryAt: revisionDate(value.nextRetryAt, 'nextRetryAt', true),
      dispatchAttempts: count(value.dispatchAttempts, 'dispatchAttempts'),
      dispatchAttemptId: isV2 && value.dispatchAttemptId !== null
        ? responseId(value.dispatchAttemptId, 'dispatchAttemptId', /^[a-f0-9]{32}$/u)
        : null,
      dispatchState: isV2
        ? enumValue(value.dispatchState, new Set([
          'queued', 'dispatch_in_flight', 'controller_accepting', 'controller_active',
          'worker_active', 'recovering_output', 'dispatch_backoff', 'blocked', 'review', 'failed'
        ]), 'dispatchState')
        : 'queued',
      recovery: Object.freeze({
        state: enumValue(recovery.state, new Set([
          'idle', 'pending', 'recovering', 'retry_wait', 'recovered', 'retry_queued', 'blocked'
        ]), 'recovery.state'),
        detected: count(recovery.detected, 'recovery.detected'),
        recovered: count(recovery.recovered, 'recovery.recovered'),
        retryQueued: count(recovery.retryQueued, 'recovery.retryQueued'),
        blocked: count(recovery.blocked, 'recovery.blocked'),
        attempt: count(recovery.attempt, 'recovery.attempt'),
        startedAt: revisionDate(recovery.startedAt, 'recovery.startedAt', true),
        nextRetryAt: revisionDate(recovery.nextRetryAt, 'recovery.nextRetryAt', true),
        message: boundedText(recovery.message, 'recovery.message', { max: 500, empty: true })
      }),
      canDispatch: value.canDispatch,
      canRedispatch: value.canRedispatch,
      canRetryPreparation: hasPreparationRetry ? value.canRetryPreparation : false,
      preparationFailed: hasPreparationRetry ? count(value.preparationFailed, 'preparationFailed') : 0,
      concurrency: Object.freeze({ ...concurrency }),
      pending: count(value.pending, 'pending'),
      active: count(value.active, 'active'),
      completed: count(value.completed, 'completed'),
      failed: count(value.failed, 'failed'),
      total: count(value.total, 'total')
    });
    if (typeof result.canRetryPreparation !== 'boolean'
      || result.canRetryPreparation !== (result.preparationFailed > 0)
      || result.preparationFailed > result.failed
      || result.pending + result.active + result.completed + result.failed !== result.total
      || (result.canDispatch && !['queued', 'active'].includes(status))) {
      fail('INVALID_RESPONSE', '返修批次状态计数或派发标记无效');
    }
    return result;
  };
  const validateRevisionBatchList = (value) => {
    if (!exactKeys(value, ['version', 'projectId', 'batches'])
      || ![1, 2].includes(value.version) || !Array.isArray(value.batches)) {
      fail('INVALID_RESPONSE', '返修批次列表无效');
    }
    const batches = value.batches.map(validateRevisionBatchStatus);
    if (new Set(batches.map((batch) => batch.batchId)).size !== batches.length) {
      fail('INVALID_RESPONSE', '返修批次列表含有重复编号');
    }
    return Object.freeze({
      version: 2,
      projectId: projectId(value.projectId),
      batches: Object.freeze(batches)
    });
  };
  return Object.freeze({ validateRevisionBatchStatus, validateRevisionBatchList });
};
