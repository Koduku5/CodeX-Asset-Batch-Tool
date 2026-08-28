import { GALLERY_RUNTIME_STATUSES } from '../../shared/gallery-batch-contract.mjs';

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
    const requiredKeys = [
      'version', 'projectId', 'batchId', 'kind', 'status', 'createdAt', 'updatedAt',
      'pending', 'active', 'completed', 'failed', 'total'
    ];
    const optionalKeys = [
      'reason', 'message', 'nextRetryAt', 'dispatchAttempts', 'canDispatch',
      'canRedispatch', 'canRetryPreparation', 'preparationFailed', 'concurrency',
      'lane', 'dispatchAttemptId', 'dispatchState', 'recovery', 'runtimeStatus',
      'projectIntegrityBlocked', 'capacity', 'queuePosition', 'availableActions'
    ];
    const suppliedOptionalKeys = optionalKeys.filter((key) => Object.hasOwn(value ?? {}, key));
    if (!exactKeys(value, [...requiredKeys, ...suppliedOptionalKeys])
      || ![1, 2, 3].includes(value.version)) {
      fail('INVALID_RESPONSE', '返修批次状态无效');
    }
    const rawStatus = boundedText(value.status, 'status', { max: 64 });
    const status = statuses.has(rawStatus) || GALLERY_RUNTIME_STATUS_SET.has(rawStatus)
      ? rawStatus
      : 'unknown';
    const kind = enumValue(value.kind, new Set(['revision', 'prompt_redraw', 'derivation']), 'kind');
    const lane = Object.hasOwn(value, 'lane')
      ? enumValue(value.lane, new Set(['gallery-revision', 'gallery-derivation']), 'lane')
      : kind === 'derivation' ? 'gallery-derivation' : 'gallery-revision';
    const rawRecovery = value.recovery ?? {
      state: 'idle', detected: 0, recovered: 0, retryQueued: 0, blocked: 0,
      attempt: 0, startedAt: null, nextRetryAt: null, message: ''
    };
    if (!exactKeys(rawRecovery, [
      'state', 'detected', 'recovered', 'retryQueued', 'blocked', 'attempt',
      'startedAt', 'nextRetryAt', 'message'
    ])) fail('INVALID_RESPONSE', '图库恢复状态无效');
    const recoveryState = GALLERY_RECOVERY_STATES.has(rawRecovery.state)
      ? rawRecovery.state
      : 'environment_blocked';
    const recovery = Object.freeze({
      state: recoveryState,
      reportedState: recoveryState === rawRecovery.state ? null : String(rawRecovery.state ?? ''),
      detected: count(rawRecovery.detected, 'recovery.detected'),
      recovered: count(rawRecovery.recovered, 'recovery.recovered'),
      retryQueued: count(rawRecovery.retryQueued, 'recovery.retryQueued'),
      blocked: count(rawRecovery.blocked, 'recovery.blocked'),
      attempt: count(rawRecovery.attempt, 'recovery.attempt'),
      startedAt: revisionDate(rawRecovery.startedAt, 'recovery.startedAt', true),
      nextRetryAt: revisionDate(rawRecovery.nextRetryAt, 'recovery.nextRetryAt', true),
      message: boundedText(rawRecovery.message, 'recovery.message', { max: 500, empty: true })
    });
    const rawConcurrency = value.concurrency;
    const configured = Number.isInteger(rawConcurrency?.configured)
      && rawConcurrency.configured >= 1 && rawConcurrency.configured <= 4
      ? rawConcurrency.configured : 3;
    const effective = Number.isInteger(rawConcurrency?.effective)
      && rawConcurrency.effective >= 1 && rawConcurrency.effective <= configured
      ? rawConcurrency.effective : configured;
    const concurrency = Object.freeze({ configured, effective });
    const rawCapacity = value.capacity;
    const capacityValid = rawCapacity !== null && typeof rawCapacity === 'object'
      && !Array.isArray(rawCapacity)
      && Number.isInteger(rawCapacity.laneLimit)
      && rawCapacity.laneLimit >= 1 && rawCapacity.laneLimit <= 4
      && Number.isInteger(rawCapacity.effective)
      && rawCapacity.effective >= 1 && rawCapacity.effective <= rawCapacity.laneLimit
      && Number.isSafeInteger(rawCapacity.active)
      && rawCapacity.active >= 0 && rawCapacity.active <= 4
      && Number.isSafeInteger(rawCapacity.available)
      && rawCapacity.available >= 0 && rawCapacity.available <= rawCapacity.effective
      && rawCapacity.available === Math.max(0, rawCapacity.effective - rawCapacity.active)
      && (rawCapacity.accountEffective === null
        || (Number.isInteger(rawCapacity.accountEffective)
          && rawCapacity.accountEffective >= 1 && rawCapacity.accountEffective <= 12));
    const capacity = capacityValid ? Object.freeze({
      laneLimit: rawCapacity.laneLimit,
      effective: rawCapacity.effective,
      active: rawCapacity.active,
      available: rawCapacity.available,
      accountEffective: rawCapacity.accountEffective,
      cooldownUntil: typeof rawCapacity.cooldownUntil === 'string'
        && Number.isFinite(Date.parse(rawCapacity.cooldownUntil))
        ? rawCapacity.cooldownUntil : null
    }) : null;
    const derivedRuntimeStatus = (() => {
      if (value.projectIntegrityBlocked === true
        || recoveryState === 'project_integrity_blocked'
        || ['integrity_blocked', 'no_trusted_image'].includes(recoveryState)) {
        return 'integrity_blocked';
      }
      if (recoveryState === 'retry_wait') return 'retry_wait';
      if (['pending', 'recovering'].includes(recoveryState)) return 'recovering_output';
      if (['blocked', 'environment_blocked'].includes(recoveryState)) return 'environment_blocked';
      if (GALLERY_RUNTIME_STATUS_SET.has(rawStatus)) return rawStatus;
      if (status === 'review') return value.failed > 0 ? 'completed_with_failures' : 'completed';
      if (status === 'failed') return value.completed + value.failed === value.total
        ? 'completed_with_failures' : 'environment_blocked';
      if (status === 'active') return 'worker_active';
      if (status === 'dispatched') return 'turn_starting';
      if (status === 'waiting_idle') return 'awaiting_capacity';
      if (status === 'queued' || status === 'preparing') return 'queued';
      return 'unknown';
    })();
    const reportedRuntimeStatus = Object.hasOwn(value, 'runtimeStatus')
      ? GALLERY_RUNTIME_STATUS_SET.has(value.runtimeStatus) ? value.runtimeStatus : 'unknown'
      : derivedRuntimeStatus;
    const recoveryForcesRuntimeStatus = value.projectIntegrityBlocked === true
      || [
        'pending', 'recovering', 'retry_wait', 'blocked', 'environment_blocked',
        'integrity_blocked', 'project_integrity_blocked', 'no_trusted_image'
      ].includes(recoveryState);
    const runtimeStatus = recoveryForcesRuntimeStatus
      ? derivedRuntimeStatus
      : reportedRuntimeStatus;
    const rawAvailableActions = value.availableActions ?? [];
    const availableActions = Array.isArray(rawAvailableActions)
      ? Object.freeze([...new Set(rawAvailableActions.filter((action) => (
        GALLERY_AVAILABLE_ACTIONS.has(action)
      )))])
      : Object.freeze([]);
    const nextRetryAt = Object.hasOwn(value, 'nextRetryAt')
      ? revisionDate(value.nextRetryAt, 'nextRetryAt', true)
      : recovery.nextRetryAt;
    const reason = typeof value.reason === 'string' && reasons.has(value.reason)
      ? value.reason : 'unknown';
    const result = Object.freeze({
      version: 3,
      projectId: projectId(value.projectId),
      batchId: responseId(value.batchId, 'batchId', batchIdPattern),
      kind,
      lane,
      status,
      reportedStatus: status === rawStatus ? null : rawStatus,
      runtimeStatus,
      reason,
      message: runtimeStatus === 'unknown'
        ? '图库后台返回了未知状态，已暂停自动操作，请刷新后重试。'
        : value.message === undefined
          ? ''
          : boundedText(value.message, 'message', { max: 500, empty: true }),
      createdAt: revisionDate(value.createdAt, 'createdAt'),
      updatedAt: revisionDate(value.updatedAt, 'updatedAt'),
      nextRetryAt,
      dispatchAttempts: value.dispatchAttempts === undefined
        ? 0 : count(value.dispatchAttempts, 'dispatchAttempts'),
      dispatchAttemptId: value.dispatchAttemptId !== undefined && value.dispatchAttemptId !== null
        ? responseId(value.dispatchAttemptId, 'dispatchAttemptId', /^[a-f0-9]{32}$/u)
        : null,
      dispatchState: value.dispatchState !== undefined
        ? enumValue(value.dispatchState, new Set([
          'queued', 'dispatch_in_flight', 'controller_accepting', 'controller_active',
          'worker_active', 'recovering_output', 'dispatch_backoff', 'blocked', 'review', 'failed'
        ]), 'dispatchState')
        : 'queued',
      recovery,
      projectIntegrityBlocked: value.projectIntegrityBlocked === true
        || recoveryState === 'project_integrity_blocked',
      canDispatch: value.canDispatch === true,
      canRedispatch: value.canRedispatch === true,
      canRetryPreparation: value.canRetryPreparation === true,
      preparationFailed: value.preparationFailed === undefined
        ? 0 : count(value.preparationFailed, 'preparationFailed'),
      concurrency,
      capacity,
      queuePosition: value.queuePosition === undefined || value.queuePosition === null
        ? null
        : Number.isSafeInteger(value.queuePosition) && value.queuePosition >= 1
          ? value.queuePosition
          : null,
      availableActions,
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
      || ![1, 2, 3].includes(value.version) || !Array.isArray(value.batches)) {
      fail('INVALID_RESPONSE', '返修批次列表无效');
    }
    const batches = value.batches.map(validateRevisionBatchStatus);
    if (new Set(batches.map((batch) => batch.batchId)).size !== batches.length) {
      fail('INVALID_RESPONSE', '返修批次列表含有重复编号');
    }
    return Object.freeze({
      version: 3,
      projectId: projectId(value.projectId),
      batches: Object.freeze(batches)
    });
  };
  return Object.freeze({ validateRevisionBatchStatus, validateRevisionBatchList });
};
const GALLERY_RUNTIME_STATUS_SET = new Set(GALLERY_RUNTIME_STATUSES);
const GALLERY_RECOVERY_STATES = new Set([
  'idle', 'pending', 'recovering', 'retry_wait', 'recovered', 'retry_queued',
  'blocked', 'environment_blocked', 'integrity_blocked',
  'project_integrity_blocked', 'no_trusted_image'
]);
const GALLERY_AVAILABLE_ACTIONS = new Set([
  'cancel', 'recheck', 'discard_requeue', 'discard'
]);
