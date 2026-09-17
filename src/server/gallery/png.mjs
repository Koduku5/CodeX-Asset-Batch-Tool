import { createHash } from 'node:crypto';

import { validatePngBytes } from '../../../engine/scripts/lib/pipeline-runtime/image-validation.mjs';
import { MAX_GALLERY_IMAGE_BYTES } from './constants.mjs';
import { fail } from './errors.mjs';

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const MAX_DIMENSION = 32_768;
const MAX_PIXELS = 128 * 1024 * 1024;

const invalid = (label, detail = '不是完整的 PNG 文件') => {
  fail('INVALID_GALLERY_IMAGE', `${label}${detail}`, { status: 422 });
};

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

export const inspectPng = (bytes, { label = '图片' } = {}) => {
  if (!Buffer.isBuffer(bytes) || bytes.length < 45 || bytes.length > MAX_GALLERY_IMAGE_BYTES) {
    fail('INVALID_GALLERY_IMAGE', `${label}不是安全的 PNG 文件`, { status: 422 });
  }
  if (!bytes.subarray(0, 8).equals(PNG_SIGNATURE)) invalid(label);
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  if (!width || !height || width > MAX_DIMENSION || height > MAX_DIMENSION
    || width * height > MAX_PIXELS) {
    invalid(label, '的 PNG 头信息无效');
  }
  if (!validatePngBytes(bytes)) invalid(label);
  return Object.freeze({ size: bytes.length, sha256: sha256(bytes), width, height });
};
