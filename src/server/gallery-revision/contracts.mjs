import path from 'node:path';

import {
  IMAGE_ID_PATTERN,
  MAX_IMAGE_REVISION_BATCH_ITEMS,
  MAX_REVISION_INSTRUCTION_CHARS,
  REVISION_BATCH_ID_PATTERN
} from '../../../engine/scripts/lib/image-revision/constants.mjs';

const PROJECT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;

export class GalleryRevisionServiceError extends Error {
  constructor(code, message, { status = 400, cause = null } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'GalleryRevisionServiceError';
    this.code = code;
    this.status = status;
  }
}

export const fail = (code, message, options) => {
  throw new GalleryRevisionServiceError(code, message, options);
};

export const requireProjectId = (value) => {
  if (typeof value !== 'string' || !PROJECT_ID_PATTERN.test(value)) {
    fail('INVALID_PROJECT_ID', '项目编号格式无效');
  }
  return value;
};

export const requireBatchId = (value) => {
  if (typeof value !== 'string' || !REVISION_BATCH_ID_PATTERN.test(value)) {
    fail('INVALID_REVISION_BATCH_ID', '返修批次编号格式无效');
  }
  return value;
};

export const requireInstruction = (value) => {
  if (
    typeof value !== 'string'
    || !value.trim()
    || value.length > MAX_REVISION_INSTRUCTION_CHARS
    || value.includes('\0')
  ) {
    fail(
      'INVALID_REVISION_INSTRUCTION',
      `返修意见必须为 1 至 ${MAX_REVISION_INSTRUCTION_CHARS} 个字符`
    );
  }
  return value.trim();
};

export const requireImageIds = (value) => {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_IMAGE_REVISION_BATCH_ITEMS) {
    fail(
      'INVALID_GALLERY_SELECTION',
      `单次返修必须选择 1 至 ${MAX_IMAGE_REVISION_BATCH_ITEMS} 张图片`
    );
  }
  if (new Set(value).size !== value.length) {
    fail('INVALID_GALLERY_SELECTION', '返修图片选择不得重复');
  }
  return [...value];
};

export const requireRevisionMode = (value) => {
  const mode = value === undefined ? 'image_edit' : value;
  if (!['image_edit', 'prompt_redraw'].includes(mode)) {
    fail('INVALID_REVISION_MODE', '返修模式无效');
  }
  return mode;
};

export const requireReferenceIds = (value, mode) => {
  if (value === undefined) return [];
  if (mode !== 'prompt_redraw') {
    if (Array.isArray(value) && value.length === 0) return [];
    fail('INVALID_REVISION_REFERENCES', '只有按 Prompt 重绘可以使用补充参考图');
  }
  if (
    !Array.isArray(value)
    || value.length > 4
    || new Set(value).size !== value.length
    || value.some((imageId) => typeof imageId !== 'string' || !IMAGE_ID_PATTERN.test(imageId))
  ) {
    fail('INVALID_REVISION_REFERENCES', '按 Prompt 重绘最多可选择 4 张不重复的图库参考图');
  }
  return [...value];
};

export const rootPathFromResolution = (resolution) => {
  const value = typeof resolution === 'string' ? resolution : resolution?.rootPath;
  if (typeof value !== 'string' || !path.isAbsolute(value) || value.includes('\0')) {
    fail('REVISION_PROJECT_UNAVAILABLE', '返修项目根不可用', { status: 503 });
  }
  return path.resolve(value);
};

export const samePath = (left, right) => {
  const normalizedLeft = path.resolve(left);
  const normalizedRight = path.resolve(right);
  return process.platform === 'win32'
    ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
    : normalizedLeft === normalizedRight;
};

export const batchState = ({ projectId, batchId, selection }) => {
  const { active, selected, summary } = selection;
  const pending = summary.pending + summary.retryableFailed;
  if (summary.total < 1) {
    fail('REVISION_BATCH_NOT_FOUND', '返修批次不存在', { status: 404 });
  }
  if (active) {
    const ownsActive = active.item.batchId === batchId;
    return {
      version: 1,
      projectId,
      batchId,
      status: ownsActive ? 'active' : 'blocked',
      pending,
      completed: summary.completed,
      failed: summary.failedAfterRetry,
      total: summary.total,
      message: ownsActive ? '返修批次正在执行' : '另一个返修批次正在执行'
    };
  }
  if (summary.completed === summary.total) {
    return {
      version: 1,
      projectId,
      batchId,
      status: 'complete',
      pending: 0,
      completed: summary.completed,
      failed: 0,
      total: summary.total,
      message: '返修批次已经完成'
    };
  }
  if (summary.preparing > 0) {
    return {
      version: 2,
      projectId,
      batchId,
      status: 'preparing',
      pending: summary.preparing,
      completed: summary.completed,
      failed: summary.preparationFailed + summary.failedAfterRetry,
      total: summary.total,
      message: '正在由 SDK 准备 Prompt 重绘请求'
    };
  }
  if (selected) {
    return {
      version: 1,
      projectId,
      batchId,
      status: 'ready',
      pending,
      completed: summary.completed,
      failed: summary.failedAfterRetry,
      total: summary.total,
      message: ''
    };
  }
  return {
    version: 1,
    projectId,
    batchId,
    status: 'blocked',
    pending: 0,
    completed: summary.completed,
    failed: summary.failedAfterRetry,
    total: summary.total,
    message: '返修批次已达到重试上限，需要人工处理'
  };
};
