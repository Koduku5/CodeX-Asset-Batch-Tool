const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
const DECISIONS = new Set(['independent', 'merge', 'new_form', 'exclude']);
const OPERATIONS = new Set(['save', 'undo', 'finalize']);
const CATEGORIES = new Set(['characters', 'creatures', 'extras', 'scenes', 'props']);
const FINGERPRINT = /^[0-9a-f]{64}$/u;
const CASE_ID = /^(?:CASE|RCASE)-[0-9a-f]{16}$/u;
const EVIDENCE_ID = /^EP[0-9]{4}-B[0-9]{5}$/u;

export class PendingAssetAdapterError extends Error {
  constructor(code, message, cause = null) {
    super(message);
    this.name = 'PendingAssetAdapterError';
    this.code = code;
    this.cause = cause;
  }
}

const fail = (code, message, cause) => { throw new PendingAssetAdapterError(code, message, cause); };
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const projectId = (value) => {
  if (typeof value !== 'string' || !PROJECT_ID.test(value)) fail('INVALID_PROJECT_ID', '项目编号无效');
  return value;
};
const text = (value, label, max = 32767) => {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) fail('INVALID_RESPONSE', `${label}无效`);
  return value;
};
const count = (value, label) => Number.isSafeInteger(value) && value >= 0 ? value : fail('INVALID_RESPONSE', `${label}无效`);
const fingerprint = (value, label, { optional = false } = {}) => {
  if (optional && value === null) return null;
  if (typeof value !== 'string' || !FINGERPRINT.test(value)) fail('INVALID_RESPONSE', `${label}无效`);
  return value;
};
const sourceManifest = (value) => {
  if (!Array.isArray(value)) fail('INVALID_RESPONSE', 'sourceManifest无效');
  const names = new Set();
  return value.map((item, index) => {
    if (!isObject(item) || Object.keys(item).length !== 3
      || !Object.hasOwn(item, 'name') || !Object.hasOwn(item, 'size') || !Object.hasOwn(item, 'sha256')) {
      fail('INVALID_RESPONSE', `sourceManifest[${index + 1}]无效`);
    }
    const name = text(item.name, `sourceManifest[${index + 1}].name`, 255);
    if (name.includes('/') || name.includes('\\') || names.has(name)
      || !Number.isSafeInteger(item.size) || item.size < 1) {
      fail('INVALID_RESPONSE', `sourceManifest[${index + 1}]无效`);
    }
    names.add(name);
    return { name, size: item.size, sha256: fingerprint(item.sha256, `sourceManifest[${index + 1}].sha256`) };
  });
};

const validateAsset = (value, label, { requireId = false, forbidId = false } = {}) => {
  if (!isObject(value)) fail('INVALID_RESPONSE', `${label}必须是对象`);
  for (const field of ['assetName', 'scriptSetting']) text(value[field], `${label}.${field}`);
  if (requireId) text(value.assetId, `${label}.assetId`, 96);
  if (forbidId && (Object.hasOwn(value, 'assetId') || Object.hasOwn(value, 'entityId'))) {
    fail('INVALID_RESPONSE', `${label}.entityId和assetId不应存在`);
  }
  if (!Array.isArray(value.aliases) || value.aliases.some((item) => typeof item !== 'string' || !item.trim())) {
    fail('INVALID_RESPONSE', `${label}.aliases无效`);
  }
  for (const field of ['firstRequiredEpisode', 'firstRequiredOrder']) {
    if (!Number.isSafeInteger(value[field]) || value[field] < 1) fail('INVALID_RESPONSE', `${label}.${field}无效`);
  }
  return value;
};

const validateTextArray = (value, label, { pattern = null } = {}) => {
  if (!Array.isArray(value)) fail('INVALID_RESPONSE', `${label}必须是数组`);
  value.forEach((item, index) => {
    const normalized = text(item, `${label}[${index + 1}]`, 2048);
    if (pattern && !pattern.test(normalized)) fail('INVALID_RESPONSE', `${label}[${index + 1}]无效`);
  });
  return value;
};

const validateEvidence = (value, label) => {
  if (!Array.isArray(value)) fail('INVALID_RESPONSE', `${label}必须是数组`);
  value.forEach((item, index) => {
    if (!isObject(item)) fail('INVALID_RESPONSE', `${label}[${index + 1}]必须是对象`);
    const blockId = text(item.blockId, `${label}[${index + 1}].blockId`, 32);
    if (!EVIDENCE_ID.test(blockId)) fail('INVALID_RESPONSE', `${label}[${index + 1}].blockId无效`);
    text(item.text, `${label}[${index + 1}].text`);
  });
};

const validateComparison = (value, label) => {
  if (!isObject(value)) fail('INVALID_RESPONSE', `${label}必须是对象`);
  text(value.candidateId, `${label}.candidateId`, 96);
  text(value.candidate, `${label}.candidate`);
  if (!CATEGORIES.has(value.category)) fail('INVALID_RESPONSE', `${label}.category无效`);
  for (const field of ['episode', 'firstRequiredOrder']) {
    if (!Number.isSafeInteger(value[field]) || value[field] < 1) fail('INVALID_RESPONSE', `${label}.${field}无效`);
  }
  if (value.assetId !== null) text(value.assetId, `${label}.assetId`, 96);
  validateAsset(value.draftAsset, `${label}.draftAsset`);
  validateTextArray(value.caseIds, `${label}.caseIds`, { pattern: CASE_ID });
  validateTextArray(value.sharedValues, `${label}.sharedValues`);
  if (!Array.isArray(value.retrievalChannels)) fail('INVALID_RESPONSE', `${label}.retrievalChannels必须是数组`);
  value.retrievalChannels.forEach((channel, index) => {
    if (!isObject(channel)) fail('INVALID_RESPONSE', `${label}.retrievalChannels[${index + 1}]无效`);
    text(channel.channel, `${label}.retrievalChannels[${index + 1}].channel`, 64);
    if (!Number.isSafeInteger(channel.score) || !Array.isArray(channel.matches)) {
      fail('INVALID_RESPONSE', `${label}.retrievalChannels[${index + 1}]无效`);
    }
  });
  validateEvidence(value.currentEvidence, `${label}.currentEvidence`);
  validateEvidence(value.peerEvidence, `${label}.peerEvidence`);
};

const validateReviewCase = (value, label) => {
  if (!isObject(value)) fail('INVALID_RESPONSE', `${label}必须是对象`);
  text(value.reviewCaseId, `${label}.reviewCaseId`, 160);
  if (!['identity', 'visual', 'production'].includes(value.kind)) {
    fail('INVALID_RESPONSE', `${label}.kind无效`);
  }
  text(value.question, `${label}.question`);
  text(value.currentResult, `${label}.currentResult`);
  if (!CATEGORIES.has(value.proposedCategory)) fail('INVALID_RESPONSE', `${label}.proposedCategory无效`);
  for (const field of ['participants', 'timeline', 'nameChain', 'conflictFacts', 'visualDifferences', 'options', 'evidence']) {
    if (!Array.isArray(value[field])) fail('INVALID_RESPONSE', `${label}.${field}必须是数组`);
  }
  value.participants.forEach((participant, index) => {
    const participantLabel = `${label}.participants[${index + 1}]`;
    if (!isObject(participant)) fail('INVALID_RESPONSE', `${participantLabel}无效`);
    text(participant.objectId, `${participantLabel}.objectId`, 160);
    text(participant.name, `${participantLabel}.name`);
    text(participant.domain, `${participantLabel}.domain`, 64);
    validateTextArray(participant.aliases, `${participantLabel}.aliases`);
    if (!Array.isArray(participant.episodes)
      || participant.episodes.some((episode) => !Number.isSafeInteger(episode) || episode < 1)) {
      fail('INVALID_RESPONSE', `${participantLabel}.episodes无效`);
    }
  });
  const optionIds = new Set();
  value.options.forEach((option, index) => {
    const optionLabel = `${label}.options[${index + 1}]`;
    if (!isObject(option)) fail('INVALID_RESPONSE', `${optionLabel}无效`);
    const id = text(option.caseOptionId, `${optionLabel}.caseOptionId`, 64);
    if (optionIds.has(id)) fail('INVALID_RESPONSE', `${optionLabel}.caseOptionId重复`);
    optionIds.add(id);
    text(option.label, `${optionLabel}.label`, 256);
    text(option.resultPreview, `${optionLabel}.resultPreview`);
  });
  if (optionIds.size < 2) fail('INVALID_RESPONSE', `${label}.options不足`);
  value.evidence.forEach((evidence, index) => {
    const evidenceLabel = `${label}.evidence[${index + 1}]`;
    if (!isObject(evidence)) fail('INVALID_RESPONSE', `${evidenceLabel}无效`);
    text(evidence.blockId, `${evidenceLabel}.blockId`, 96);
    text(evidence.text, `${evidenceLabel}.text`);
    if (!Number.isSafeInteger(evidence.episode) || evidence.episode < 1) {
      fail('INVALID_RESPONSE', `${evidenceLabel}.episode无效`);
    }
  });
  return optionIds;
};

const validateState = (value) => {
  const stateFields = new Set([
    'version', 'projectId', 'ready', 'analysisComplete', 'overviewComplete',
    'sourceManifest', 'worldOverviewFingerprint', 'decisionRevision',
    'pendingCount', 'decidedCount', 'items', 'targets'
  ]);
  if (!isObject(value) || value.version !== 1 || typeof value.ready !== 'boolean'
    || typeof value.analysisComplete !== 'boolean' || typeof value.overviewComplete !== 'boolean'
    || !Array.isArray(value.items) || !Array.isArray(value.targets)
    || Object.keys(value).length !== stateFields.size
    || Object.keys(value).some((key) => !stateFields.has(key))) {
    fail('INVALID_RESPONSE', '待确认窗口状态无效');
  }
  const id = projectId(value.projectId);
  const manifest = sourceManifest(value.sourceManifest);
  const overviewFingerprint = fingerprint(value.worldOverviewFingerprint, 'worldOverviewFingerprint', { optional: true });
  const decisionRevision = fingerprint(value.decisionRevision, 'decisionRevision');
  if (value.ready && (!manifest.length || overviewFingerprint === null)) {
    fail('INVALID_RESPONSE', '可提交状态缺少并发校验快照');
  }
  const items = value.items.map((item, index) => {
    if (!isObject(item)) fail('INVALID_RESPONSE', `待确认项 ${index + 1} 无效`);
    text(item.pendingId, `待确认项 ${index + 1}.pendingId`, 96);
    text(item.candidate, `待确认项 ${index + 1}.candidate`);
    if (!CATEGORIES.has(item.proposedCategory)) fail('INVALID_RESPONSE', `待确认项 ${index + 1}.proposedCategory无效`);
    if (item.status !== 'pending' && item.status !== 'resolved') {
      fail('INVALID_RESPONSE', `待确认项 ${index + 1}.status无效`);
    }
    for (const field of ['firstRequiredEpisode', 'firstRequiredOrder']) {
      if (!Number.isSafeInteger(item[field]) || item[field] < 1) {
        fail('INVALID_RESPONSE', `待确认项 ${index + 1}.${field}无效`);
      }
    }
    validateAsset(item.draftAsset, `待确认项 ${index + 1}.draftAsset`);
    if (!Array.isArray(item.conflicts)) fail('INVALID_RESPONSE', `待确认项 ${index + 1}.conflicts无效`);
    const reviewOptionIds = Object.hasOwn(item, 'reviewCase')
      ? validateReviewCase(item.reviewCase, `待确认项 ${index + 1}.reviewCase`)
      : null;
    if (Object.hasOwn(item, 'comparisons')) {
      if (!Array.isArray(item.comparisons)) fail('INVALID_RESPONSE', `待确认项 ${index + 1}.comparisons无效`);
      item.comparisons.forEach((comparison, comparisonIndex) => (
        validateComparison(comparison, `待确认项 ${index + 1}.comparisons[${comparisonIndex + 1}]`)
      ));
    }
    if (item.status === 'resolved') {
      if (reviewOptionIds) {
        if (typeof item.caseOptionId !== 'string' || !reviewOptionIds.has(item.caseOptionId)
          || item.caseOptionId === 'defer') {
          fail('INVALID_RESPONSE', `待确认项 ${index + 1}.caseOptionId无效`);
        }
        return item;
      }
      if (!DECISIONS.has(item.decision)) fail('INVALID_RESPONSE', `待确认项 ${index + 1}.decision无效`);
      const hasAssetTarget = Object.hasOwn(item, 'targetAssetId');
      const hasPendingTarget = Object.hasOwn(item, 'targetPendingId');
      const targetCount = Number(hasAssetTarget) + Number(hasPendingTarget);
      if ((item.decision === 'merge' || item.decision === 'new_form') && targetCount !== 1) {
        fail('INVALID_RESPONSE', `待确认项 ${index + 1}目标无效`);
      }
      if ((item.decision === 'independent' || item.decision === 'exclude') && targetCount !== 0) {
        fail('INVALID_RESPONSE', `待确认项 ${index + 1}目标无效`);
      }
      if (hasAssetTarget) text(item.targetAssetId, `待确认项 ${index + 1}.targetAssetId`, 96);
      if (hasPendingTarget) text(item.targetPendingId, `待确认项 ${index + 1}.targetPendingId`, 96);
      const needsFinalAsset = item.decision === 'independent' || item.decision === 'new_form'
        || (item.decision === 'merge' && hasAssetTarget);
      if (needsFinalAsset) {
        validateAsset(item.finalAsset, `待确认项 ${index + 1}.finalAsset`, { forbidId: true });
      } else if (Object.hasOwn(item, 'finalAsset')) {
        fail('INVALID_RESPONSE', `待确认项 ${index + 1}.finalAsset不应存在`);
      }
    }
    return item;
  });
  const targetKeys = new Set();
  const targets = value.targets.map((target, index) => {
    const label = `形态目标 ${index + 1}`;
    if (!isObject(target) || !CATEGORIES.has(target.category)
      || (target.targetKind !== 'asset' && target.targetKind !== 'pending')) {
      fail('INVALID_RESPONSE', `${label} 无效`);
    }
    text(target.assetName, `合并目标 ${index + 1}.assetName`);
    const expectedKeys = target.targetKind === 'asset'
      ? new Set(['targetKind', 'category', 'assetId', 'assetName', 'record'])
      : new Set(['targetKind', 'category', 'pendingId', 'assetName', 'record']);
    if (Object.keys(target).length !== expectedKeys.size
      || Object.keys(target).some((key) => !expectedKeys.has(key))) {
      fail('INVALID_RESPONSE', `${label} 字段无效`);
    }
    if (target.targetKind === 'asset') {
      text(target.assetId, `${label}.assetId`, 96);
      if (targetKeys.has(`asset:${target.assetId}`)) fail('INVALID_RESPONSE', `${label}重复`);
      targetKeys.add(`asset:${target.assetId}`);
      validateAsset(target.record, `${label}.record`, { requireId: true });
      if (target.record.assetId !== target.assetId) fail('INVALID_RESPONSE', `${label}.assetId不一致`);
    } else {
      text(target.pendingId, `${label}.pendingId`, 96);
      if (targetKeys.has(`pending:${target.pendingId}`)) fail('INVALID_RESPONSE', `${label}重复`);
      targetKeys.add(`pending:${target.pendingId}`);
      validateAsset(target.record, `${label}.record`, { forbidId: true });
      const source = items.find((item) => item.pendingId === target.pendingId);
      if (!source || source.status !== 'resolved'
        || (source.decision !== 'independent' && source.decision !== 'new_form')
        || source.proposedCategory !== target.category) {
        fail('INVALID_RESPONSE', `${label}没有对应的未来资产决定`);
      }
    }
    if (target.record.assetName !== target.assetName) fail('INVALID_RESPONSE', `${label}.assetName不一致`);
    return target;
  });
  return Object.freeze({
    version: 1,
    projectId: id,
    ready: value.ready,
    analysisComplete: value.analysisComplete,
    overviewComplete: value.overviewComplete,
    sourceManifest: Object.freeze(manifest),
    worldOverviewFingerprint: overviewFingerprint,
    decisionRevision,
    pendingCount: count(value.pendingCount, 'pendingCount'),
    decidedCount: count(value.decidedCount, 'decidedCount'),
    items: Object.freeze(items),
    targets: Object.freeze(targets)
  });
};

const validateReceipt = (value) => {
  if (!isObject(value) || value.ok !== true || typeof value.finalized !== 'boolean') {
    fail('INVALID_RESPONSE', '人工确认回执无效');
  }
  return { ...value, projectId: projectId(value.projectId) };
};

const validateDecisionRequest = (value, operation) => {
  const common = new Set([
    'operation', 'expectedSourceManifest', 'expectedWorldOverviewFingerprint', 'expectedDecisionRevision'
  ]);
  const allowed = operation === 'save'
    ? new Set([...common, 'pendingId', 'decision', 'resolution', 'targetAssetId', 'targetPendingId', 'finalAsset',
      'reviewCaseId', 'caseOptionId'])
    : operation === 'undo' ? new Set([...common, 'pendingId', 'reviewCaseId']) : common;
  const extra = Object.keys(value).filter((key) => !allowed.has(key));
  if (extra.length) fail('INVALID_DECISION', `人工决定包含不允许的字段：${extra.join('、')}`);
  if (operation !== 'finalize') {
    const hasPending = Object.hasOwn(value, 'pendingId');
    const hasReview = Object.hasOwn(value, 'reviewCaseId');
    if (hasPending === hasReview) fail('INVALID_DECISION', '必须且只能提供 pendingId 或 reviewCaseId');
    if (hasReview) text(value.reviewCaseId, 'reviewCaseId', 160);
    else text(value.pendingId, 'pendingId', 96);
  }
  if (operation !== 'save') return;
  if (Object.hasOwn(value, 'reviewCaseId')) {
    text(value.caseOptionId, 'caseOptionId', 64);
    const forbidden = ['decision', 'resolution', 'targetAssetId', 'targetPendingId', 'finalAsset']
      .filter((field) => Object.hasOwn(value, field));
    if (forbidden.length) fail('INVALID_DECISION', '组件级确认不得提交任意资产变更字段');
    return;
  }
  if (!DECISIONS.has(value.decision)) fail('INVALID_DECISION', '人工决定无效');
  text(value.resolution, 'resolution');
  const hasAssetTarget = Object.hasOwn(value, 'targetAssetId');
  const hasPendingTarget = Object.hasOwn(value, 'targetPendingId');
  const targetCount = Number(hasAssetTarget) + Number(hasPendingTarget);
  if (hasAssetTarget) text(value.targetAssetId, 'targetAssetId', 96);
  if (hasPendingTarget) text(value.targetPendingId, 'targetPendingId', 96);
  if ((value.decision === 'merge' || value.decision === 'new_form') && targetCount !== 1) {
    fail('INVALID_DECISION', '复用已有形态或同实体新形态必须且只能选择一个目标');
  }
  if ((value.decision === 'independent' || value.decision === 'exclude') && targetCount !== 0) {
    fail('INVALID_DECISION', '全新实体或排除不得选择目标');
  }
  const requiresFinal = value.decision === 'independent' || value.decision === 'new_form'
    || (value.decision === 'merge' && hasAssetTarget);
  if (requiresFinal) validateAsset(value.finalAsset, 'finalAsset', { forbidId: true });
  else if (Object.hasOwn(value, 'finalAsset')) fail('INVALID_DECISION', '当前决定不得提交 finalAsset');
};

const unwrap = (payload, validator, label) => {
  if (!isObject(payload) || payload.ok !== true || !Object.hasOwn(payload, 'data')) fail('INVALID_RESPONSE', `${label}响应无效`);
  return validator(payload.data);
};

export class PendingAssetAdapter {
  constructor({ fetchImpl = globalThis.fetch?.bind(globalThis), baseUrl = '' } = {}) {
    this.fetchImpl = fetchImpl;
    this.baseUrl = String(baseUrl || '').replace(/\/+$/u, '');
  }

  async request(pathname, init, validator, label) {
    if (typeof this.fetchImpl !== 'function') fail('CAPABILITY_UNAVAILABLE', '人工确认接口不可用');
    let response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${pathname}`, {
        ...init,
        headers: {
          accept: 'application/json',
          ...(typeof init.body === 'string' ? { 'content-type': 'application/json' } : {})
        }
      });
    } catch (error) {
      fail('NETWORK_ERROR', `${label}请求失败`, error);
    }
    let payload;
    try { payload = await response.json(); } catch (error) { fail('INVALID_RESPONSE', `${label}未返回有效 JSON`, error); }
    if (!response.ok) fail(payload?.error?.code || 'HTTP_ERROR', payload?.error?.message || `${label}失败`);
    return unwrap(payload, validator, label);
  }

  async getState({ projectId: requestedProjectId }) {
    const id = projectId(requestedProjectId);
    const state = await this.request(
      `/api/projects/${encodeURIComponent(id)}/pending-assets`,
      { method: 'GET' },
      validateState,
      '读取待确认资产'
    );
    if (state.projectId !== id) fail('PROJECT_MISMATCH', '待确认状态不属于当前项目');
    return state;
  }

  async resolve({ projectId: requestedProjectId, ...decision }) {
    const id = projectId(requestedProjectId);
    const operation = decision.operation ?? 'save';
    if (!OPERATIONS.has(operation)) fail('INVALID_OPERATION', '人工确认操作无效');
    validateDecisionRequest(decision, operation);
    const receipt = await this.request(
      `/api/projects/${encodeURIComponent(id)}/pending-assets/resolve`,
      { method: 'POST', body: JSON.stringify({ ...decision, operation }) },
      validateReceipt,
      '提交人工确认'
    );
    if (receipt.projectId !== id) fail('PROJECT_MISMATCH', '人工确认回执不属于当前项目');
    return receipt;
  }
}
