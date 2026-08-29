import { validateManagedClaimId } from '../managed-codex-workspace/contracts.mjs';
import {
  quarantineReasonRequiresProjectBlock,
  validateQuarantinedResults
} from './quarantined-result-contract.mjs';

export const QUARANTINE_ACTION_RESOLUTION_VERSION = 1;

const ACTIONS = new Set([
  'recheck_quarantined_result',
  'discard_quarantined_result'
]);
const OUTCOMES = new Set([
  'retained',
  'committed',
  'discarded_requeued',
  'discarded_closed'
]);
const TERMINAL_PHASES = new Set([
  'completed',
  'completed_with_failures',
  'completed_with_blocked',
  'cancelled'
]);
const EXACT_KEYS = Object.freeze([
  'version',
  'action',
  'claimId',
  'outcome',
  'quarantinedResults',
  'projectIntegrityBlocked',
  'terminalPhase',
  'targetedRetryQueued'
]);

const isRecord = (value) => value !== null && typeof value === 'object'
  && !Array.isArray(value);
const exactKeys = (value, expected) => isRecord(value)
  && Object.keys(value).sort().join('\0') === [...expected].sort().join('\0');

const invalid = (message) => {
  const error = new Error(`隔离操作结果无效：${message}`);
  error.code = 'QUARANTINE_RESOLUTION_INVALID';
  error.status = 503;
  throw error;
};

export const validateQuarantineActionResolution = (value, {
  action,
  claimId,
  requeue = null,
  expectedQuarantinedResults
}) => {
  if (!ACTIONS.has(action)) throw new TypeError('unsupported quarantine action');
  const expectedClaimId = validateManagedClaimId(claimId);
  if (!exactKeys(value, EXACT_KEYS)
    || value.version !== QUARANTINE_ACTION_RESOLUTION_VERSION
    || value.action !== action
    || value.claimId !== expectedClaimId
    || !OUTCOMES.has(value.outcome)
    || typeof value.projectIntegrityBlocked !== 'boolean'
    || !TERMINAL_PHASES.has(value.terminalPhase)
    || typeof value.targetedRetryQueued !== 'boolean') {
    invalid('字段、身份或枚举值不符合合同');
  }
  const quarantinedResults = validateQuarantinedResults(value.quarantinedResults);
  const expectedResults = validateQuarantinedResults(expectedQuarantinedResults);
  const expectedTarget = expectedResults.find((entry) => entry.claimId === expectedClaimId);
  if (!expectedTarget) invalid('原始隔离结果中不存在目标 claim');
  const stillPresent = quarantinedResults.some((entry) => entry.claimId === expectedClaimId);
  const expectedAfterRemoval = expectedResults.filter(
    (entry) => entry.claimId !== expectedClaimId
  );
  const expectedResultJson = JSON.stringify(
    action === 'recheck_quarantined_result' && value.outcome === 'retained'
      ? expectedResults
      : expectedAfterRemoval
  );
  if (JSON.stringify(quarantinedResults) !== expectedResultJson) {
    invalid('单项操作不得修改、替换或移除其他隔离结果');
  }
  if (quarantinedResults.some((entry) => (
    quarantineReasonRequiresProjectBlock(entry.reasonCode)
  )) && !value.projectIntegrityBlocked) {
    invalid('剩余正式状态冲突必须保持项目级阻断');
  }
  if (action === 'discard_quarantined_result'
    && quarantineReasonRequiresProjectBlock(expectedTarget.reasonCode)
    && !value.projectIntegrityBlocked) {
    invalid('放弃隔离图片不能解除项目正式状态冲突');
  }
  const blocked = quarantinedResults.length > 0 || value.projectIntegrityBlocked;
  if ((blocked && value.terminalPhase !== 'completed_with_blocked')
    || (!blocked && value.terminalPhase === 'completed_with_blocked')) {
    invalid('终态与剩余安全阻断不一致');
  }

  if (action === 'recheck_quarantined_result') {
    if (requeue !== null || !['retained', 'committed'].includes(value.outcome)
      || value.targetedRetryQueued
      || (value.outcome === 'retained') !== stillPresent) {
      invalid('重新检查不得生成图片，且必须明确保留或提交原结果');
    }
  } else {
    if (typeof requeue !== 'boolean'
      || stillPresent
      || value.outcome !== (requeue ? 'discarded_requeued' : 'discarded_closed')
      || value.targetedRetryQueued !== requeue) {
      invalid('放弃结果必须与定向重试决定完全一致');
    }
  }
  return Object.freeze({ ...value, quarantinedResults });
};

const unavailable = () => {
  const error = new Error('隔离结果的权威证据处理服务尚未启用');
  error.code = 'QUARANTINE_ACTION_UNAVAILABLE';
  error.status = 503;
  throw error;
};

export const createUnavailableQuarantineActionResolver = () => Object.freeze({
  async recheckQuarantinedResult() { unavailable(); },
  async discardQuarantinedResult() { unavailable(); }
});

export const createRecoveryPortQuarantineActionResolver = ({ recoveryPort } = {}) => {
  if (!recoveryPort
    || typeof recoveryPort.recheckQuarantinedResult !== 'function'
    || typeof recoveryPort.discardQuarantinedResult !== 'function') {
    throw new TypeError('recoveryPort must expose both quarantine actions');
  }
  return Object.freeze({
    recheckQuarantinedResult: (input) => recoveryPort.recheckQuarantinedResult(input),
    discardQuarantinedResult: (input) => recoveryPort.discardQuarantinedResult(input)
  });
};
