import { fail, projectId, BATCH_ID, IMAGE_ID } from './gallery-adapter-contracts.mjs';
const statuses = new Set(['waiting_reference', 'queued', 'active', 'pausing', 'paused', 'cancelling', 'cancelled', 'completed', 'completed_with_failures']);
const itemStatuses = ['waiting_reference', 'queued', 'active', 'completed', 'failed', 'cancelled'];
/** @returns {import('../features/gallery/gallery-derivation-types').DerivationBatch} */
export function validateDerivationBatch(value) {
  if (!value || value.version !== 1 || !BATCH_ID.test(value.batchId) || !statuses.has(value.status)
    || !['running', 'paused', 'cancelled'].includes(value.state) || !Array.isArray(value.items)
    || !Number.isSafeInteger(value.total) || value.total < 1 || value.total > 10000 || value.items.length !== value.total
    || !Number.isFinite(Date.parse(value.createdAt)) || !Number.isFinite(Date.parse(value.updatedAt))) fail('INVALID_RESPONSE', '衍生批次状态无效');
  projectId(value.projectId);
  for (const status of itemStatuses) {
    if (!Number.isSafeInteger(value[status]) || value[status] < 0
      || value[status] !== value.items.filter((item) => item.status === status).length) fail('INVALID_RESPONSE', '衍生批次数量不一致');
  }
  for (const item of value.items) {
    if (!itemStatuses.includes(item.status) || !['sourceLabel', 'targetLabel', 'message'].every((key) => typeof item[key] === 'string')
      || ![item.imageId, item.sourceImageId].every((id) => id === null || IMAGE_ID.test(id))
      || !(item.targetStyleId === null || /^style-[a-f0-9]{32}$/u.test(item.targetStyleId))) fail('INVALID_RESPONSE', '衍生需求项状态无效');
  }
  if (!['canPause', 'canResume', 'canCancel', 'canRetry'].every((key) => typeof value[key] === 'boolean')
    || value.execution !== null && (!value.execution || typeof value.execution.runtimeStatus !== 'string'
      || typeof value.execution.message !== 'string' || typeof value.execution.canRedispatch !== 'boolean')) fail('INVALID_RESPONSE', '衍生执行状态无效');
  return value;
}
