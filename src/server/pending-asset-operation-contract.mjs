const DECISIONS = new Set(['independent', 'merge', 'new_form', 'exclude']);
const OPERATIONS = new Set(['save', 'undo', 'finalize']);
const FINGERPRINT = /^[0-9a-f]{64}$/u;
const cleanText = (value) => typeof value === 'string' ? value.trim() : '';
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export function validatePendingOperationInput(value, operation, { fail, validateSourceManifest }) {
  if (!OPERATIONS.has(operation)) fail('INVALID_PENDING_DECISION', '人工确认操作无效');
  if (!isObject(value)) fail('INVALID_PENDING_DECISION', '人工确认提交必须是对象');
  const common = [
    'operation', 'expectedSourceManifest', 'expectedWorldOverviewFingerprint', 'expectedDecisionRevision'
  ];
  const allowed = new Set(operation === 'save'
    ? [...common, 'pendingId', 'decision', 'resolution', 'targetAssetId', 'targetPendingId', 'finalAsset',
      'reviewCaseId', 'caseOptionId']
    : operation === 'undo' ? [...common, 'pendingId', 'reviewCaseId'] : common);
  const extra = Object.keys(value).filter((key) => !allowed.has(key));
  if (extra.length) fail('INVALID_PENDING_DECISION', `人工确认提交包含不允许的字段：${extra.join('、')}`);
  const fingerprint = (candidate, label) => {
    if (typeof candidate !== 'string' || !FINGERPRINT.test(candidate)) {
      fail('INVALID_PENDING_DECISION', `${label} 必须是小写 SHA-256`);
    }
    return candidate;
  };
  const normalized = {
    operation,
    expectedSourceManifest: validateSourceManifest(value.expectedSourceManifest),
    expectedWorldOverviewFingerprint: fingerprint(
      value.expectedWorldOverviewFingerprint, 'expectedWorldOverviewFingerprint'
    ),
    expectedDecisionRevision: fingerprint(value.expectedDecisionRevision, 'expectedDecisionRevision')
  };
  if (operation !== 'finalize') {
    const pendingId = cleanText(value.pendingId);
    const reviewCaseId = cleanText(value.reviewCaseId);
    if (Boolean(pendingId) === Boolean(reviewCaseId)) {
      fail('INVALID_PENDING_DECISION', '必须且只能提供 pendingId 或 reviewCaseId');
    }
    if (pendingId) {
      if (pendingId.length > 96) fail('INVALID_PENDING_DECISION', 'pendingId 无效');
      normalized.pendingId = pendingId;
    } else {
      if (reviewCaseId.length > 160) fail('INVALID_PENDING_DECISION', 'reviewCaseId 无效');
      normalized.reviewCaseId = reviewCaseId;
    }
  }
  if (operation === 'save' && normalized.reviewCaseId) {
    const caseOptionId = cleanText(value.caseOptionId);
    if (!caseOptionId || caseOptionId.length > 64) fail('INVALID_PENDING_DECISION', 'caseOptionId 无效');
    const forbidden = ['decision', 'resolution', 'targetAssetId', 'targetPendingId', 'finalAsset']
      .filter((field) => Object.hasOwn(value, field));
    if (forbidden.length) fail('INVALID_PENDING_DECISION', '组件级确认不得提交任意资产变更字段');
    normalized.caseOptionId = caseOptionId;
  } else if (operation === 'save') {
    const decision = cleanText(value.decision);
    const resolution = cleanText(value.resolution);
    if (!DECISIONS.has(decision)) fail('INVALID_PENDING_DECISION', 'decision 无效');
    if (!resolution || resolution.length > 32767) fail('INVALID_PENDING_DECISION', 'resolution 无效');
    const hasAssetTarget = Object.hasOwn(value, 'targetAssetId');
    const hasPendingTarget = Object.hasOwn(value, 'targetPendingId');
    const targetAssetId = cleanText(value.targetAssetId);
    const targetPendingId = cleanText(value.targetPendingId);
    if (hasAssetTarget && (!targetAssetId || targetAssetId.length > 96)) {
      fail('INVALID_PENDING_DECISION', 'targetAssetId 无效');
    }
    if (hasPendingTarget && (!targetPendingId || targetPendingId.length > 96)) {
      fail('INVALID_PENDING_DECISION', 'targetPendingId 无效');
    }
    const targetCount = Number(hasAssetTarget) + Number(hasPendingTarget);
    const hasFinalAsset = Object.hasOwn(value, 'finalAsset');
    if ((decision === 'merge' || decision === 'new_form') && targetCount !== 1) {
      fail('INVALID_PENDING_DECISION', '复用已有形态或同实体新形态必须且只能提供一个目标');
    }
    if ((decision === 'independent' || decision === 'exclude') && targetCount !== 0) {
      fail('INVALID_PENDING_DECISION', '全新实体或排除决定不得提供目标');
    }
    const requiresFinal = decision === 'independent' || decision === 'new_form'
      || (decision === 'merge' && hasAssetTarget);
    if (requiresFinal && !isObject(value.finalAsset)) {
      fail('INVALID_PENDING_DECISION', '当前决定必须提供最终完整记录');
    }
    if (requiresFinal
      && (Object.hasOwn(value.finalAsset, 'assetId') || Object.hasOwn(value.finalAsset, 'entityId'))) {
      fail('INVALID_PENDING_DECISION', '最终记录不得填写 entityId 或 assetId');
    }
    if (!requiresFinal && hasFinalAsset) fail('INVALID_PENDING_DECISION', '当前决定不得提供最终记录');
    Object.assign(normalized, {
      decision, resolution,
      ...(hasAssetTarget ? { targetAssetId } : {}),
      ...(hasPendingTarget ? { targetPendingId } : {}),
      ...(requiresFinal ? { finalAsset: value.finalAsset } : {})
    });
  }
  let encoded;
  try { encoded = JSON.stringify(normalized); } catch { fail('INVALID_PENDING_DECISION', '人工确认提交无法序列化'); }
  if (Buffer.byteLength(encoded, 'utf8') > 128 * 1024) {
    fail('INVALID_PENDING_DECISION', '人工确认提交超过大小上限', 413);
  }
  return JSON.parse(encoded);
}
