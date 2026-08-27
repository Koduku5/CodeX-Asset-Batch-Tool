const KNOWN_REASON_PRESENTATIONS = Object.freeze({
  CLAIM_ID_MISMATCH: ['Claim 身份不一致', '结果无法证明属于当前 claim。'],
  NONCE_MISMATCH: ['调用凭据不一致', '结果使用的调用 nonce 与当前 claim 不一致。'],
  EXECUTION_ID_MISMATCH: ['执行身份不一致', '结果不属于当前普通出图 execution。'],
  FENCE_EPOCH_MISMATCH: ['写入围栏已失效', '结果越过了当前有效的写入 fence。'],
  THREAD_ID_MISMATCH: ['任务线程不一致', '结果无法证明来自登记的 Codex 线程。'],
  TURN_ID_MISMATCH: ['任务轮次不一致', '结果无法证明来自登记的生成轮次。'],
  ITEM_ID_MISMATCH: ['图片项目不一致', '结果无法证明来自登记的 ImageGen 项目。'],
  PROMPT_EVIDENCE_MISMATCH: ['提示词证据不一致', '实际 ImageGen 调用与冻结提示词证据不一致。'],
  PNG_SHA256_MISMATCH: ['图片哈希不一致', 'PNG 内容与登记的 SHA-256 证据不一致。'],
  SOURCE_FINGERPRINT_CHANGED: ['来源图已变化', '来源图片指纹在执行期间发生了变化。'],
  REFERENCE_FINGERPRINT_CHANGED: ['参考图已变化', '参考图片指纹在执行期间发生了变化。'],
  MULTIPLE_IMAGE_CANDIDATES: ['无法唯一确认图片', '找到了多个候选结果，当前证据不能唯一确认归属。'],
  FORMAL_OUTPUT_HASH_CONFLICT: ['正式输出哈希冲突', '正式输出位置已存在内容不同的图片。'],
  GALLERY_RECEIPT_CONFLICT: ['图库凭据冲突', '同一 Gallery imageId 的不可变凭据内容不一致。'],
  PROJECT_ROOT_IDENTITY_CONFLICT: ['项目根身份冲突', '当前项目根与任务登记的项目身份不一致。'],
  ASSET_IDENTITY_CONFLICT: ['资产身份冲突', '正式资产身份与任务证据不一致。'],
  FORMAL_VERSION_POINTER_CONFLICT: ['正式版本指针冲突', '当前正式版本指针无法安全更新。'],
  CANCELLATION_EVIDENCE_INCOMPLETE: ['取消收尾证据不完整', '图片已经生成，但在收尾期限内无法补全可信证据。'],
  MANAGED_THREAD_STEERED: ['托管线程受到外部干预', 'Codex 托管线程中的实际调用已偏离冻结任务证据。'],
});

const GENERIC_PRESENTATION = Object.freeze({
  known: false,
  title: '未知安全阻断',
  detail: '检测到无法识别的安全阻断原因。图片不会被直接采用，请保留诊断记录并重新检查证据。',
});
const NO_ACTIONS = Object.freeze({ canDiscard: false, canRecheck: false });

export function quarantineReasonPresentation(reasonCode) {
  if (typeof reasonCode !== 'string') return GENERIC_PRESENTATION;
  const known = KNOWN_REASON_PRESENTATIONS[reasonCode];
  return known
    ? Object.freeze({ known: true, title: known[0], detail: known[1] })
    : GENERIC_PRESENTATION;
}

export function quarantineActionAvailability(
  availableActions,
  { projectIntegrityBlocked = false } = {}
) {
  if (projectIntegrityBlocked || !Array.isArray(availableActions)) return NO_ACTIONS;
  return Object.freeze({
    canDiscard: availableActions.includes('discard_quarantined_result'),
    canRecheck: availableActions.includes('recheck_quarantined_result'),
  });
}
