import { join } from 'node:path';

import { GALLERY_REQUEST_ID_PATTERN } from '../../shared/gallery-batch-contract.mjs';
import { IMAGE_ID_PATTERN } from './constants.mjs';
import { fail } from './errors.mjs';
import { writeJsonImmutable } from './persistence.mjs';
import { ensureSafeDirectory, readSafeJson } from './path-safety.mjs';

export const assertCurrentOperationId = (value) => {
  if (typeof value !== 'string' || !GALLERY_REQUEST_ID_PATTERN.test(value)) {
    fail('INVALID_GALLERY_REQUEST_ID', '设置当前主图请求编号无效');
  }
  return value;
};

const operationPath = (paths, operationId) => join(paths.currentOperations, `${operationId}.json`);

const normalizeOperation = (value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || value.version !== 1
    || typeof value.operationId !== 'string'
    || !GALLERY_REQUEST_ID_PATTERN.test(value.operationId)
    || typeof value.imageId !== 'string'
    || !IMAGE_ID_PATTERN.test(value.imageId)
    || !value.result || typeof value.result !== 'object' || Array.isArray(value.result)
    || value.result.version !== 1
    || value.result.imageId !== value.imageId
    || value.result.currentImageId !== value.imageId
    || typeof value.result.projectId !== 'string'
    || typeof value.result.assetId !== 'string') {
    fail('GALLERY_CURRENT_OPERATION_INVALID', '设置当前主图操作记录无效', { status: 409 });
  }
  return value;
};

export const readCurrentOperation = async (projectRoot, paths, operationId) => {
  const value = await readSafeJson(projectRoot, operationPath(paths, operationId), { optional: true });
  return value === null ? null : normalizeOperation(value);
};

export const storeCurrentOperation = async (
  projectRoot,
  paths,
  { operationId, imageId, result },
  { beforeWrite = null } = {}
) => {
  await ensureSafeDirectory(projectRoot, paths.currentOperations, { beforeCreate: beforeWrite });
  const record = {
    version: 1,
    operationId,
    imageId,
    result
  };
  const created = await writeJsonImmutable(
    projectRoot,
    operationPath(paths, operationId),
    record,
    { beforeWrite }
  );
  if (!created) {
    const existing = await readCurrentOperation(projectRoot, paths, operationId);
    if (existing.imageId !== imageId || JSON.stringify(existing.result) !== JSON.stringify(result)) {
      fail('GALLERY_CURRENT_OPERATION_CONFLICT', '设置当前主图请求编号已绑定其他操作', {
        status: 409
      });
    }
  }
  return record;
};
