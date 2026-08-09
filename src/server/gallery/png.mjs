import { createHash } from 'node:crypto';

import { MAX_GALLERY_IMAGE_BYTES } from './constants.mjs';
import { fail } from './errors.mjs';

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const MAX_DIMENSION = 32_768;
const MAX_PIXELS = 128 * 1024 * 1024;
const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, value) => {
  let crc = value;
  for (let bit = 0; bit < 8; bit += 1) crc = (crc & 1) ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  return crc >>> 0;
});

const chunkCrc = (bytes, start, end) => {
  let crc = 0xffffffff;
  for (let index = start; index < end; index += 1) {
    crc = CRC_TABLE[(crc ^ bytes[index]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
};

const invalid = (label, detail = '不是完整的 PNG 文件') => {
  fail('INVALID_GALLERY_IMAGE', `${label}${detail}`, { status: 422 });
};

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

export const inspectPng = (bytes, { label = '图片' } = {}) => {
  if (!Buffer.isBuffer(bytes) || bytes.length < 45 || bytes.length > MAX_GALLERY_IMAGE_BYTES) {
    fail('INVALID_GALLERY_IMAGE', `${label}不是安全的 PNG 文件`, { status: 422 });
  }
  if (!bytes.subarray(0, 8).equals(PNG_SIGNATURE)) invalid(label);
  let offset = 8;
  let chunkCount = 0;
  let seenHeader = false;
  let seenData = false;
  let seenEnd = false;
  while (offset < bytes.length) {
    if (offset + 12 > bytes.length || chunkCount > 65_536) invalid(label);
    const length = bytes.readUInt32BE(offset);
    const typeStart = offset + 4;
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    const chunkEnd = dataEnd + 4;
    if (dataEnd < dataStart || chunkEnd > bytes.length) invalid(label);
    const type = bytes.toString('ascii', typeStart, dataStart);
    if (!/^[A-Za-z]{4}$/u.test(type)
      || bytes.readUInt32BE(dataEnd) !== chunkCrc(bytes, typeStart, dataEnd)) invalid(label);
    if (!seenHeader && (type !== 'IHDR' || length !== 13)) invalid(label);
    if (type === 'IHDR') {
      if (seenHeader || length !== 13 || offset !== 8) invalid(label);
      seenHeader = true;
    } else if (type === 'IDAT') {
      if (!seenHeader || seenEnd) invalid(label);
      seenData = true;
    } else if (type === 'IEND') {
      if (!seenHeader || !seenData || seenEnd || length !== 0 || chunkEnd !== bytes.length) invalid(label);
      seenEnd = true;
    }
    offset = chunkEnd;
    chunkCount += 1;
  }
  if (!seenHeader || !seenData || !seenEnd || offset !== bytes.length) invalid(label);
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  const bitDepth = bytes[24];
  const colorType = bytes[25];
  const compression = bytes[26];
  const filter = bytes[27];
  const interlace = bytes[28];
  const validDepths = {
    0: new Set([1, 2, 4, 8, 16]),
    2: new Set([8, 16]),
    3: new Set([1, 2, 4, 8]),
    4: new Set([8, 16]),
    6: new Set([8, 16])
  };
  if (!width || !height || width > MAX_DIMENSION || height > MAX_DIMENSION
    || width * height > MAX_PIXELS || !validDepths[colorType]?.has(bitDepth)
    || compression !== 0 || filter !== 0
    || ![0, 1].includes(interlace)) {
    invalid(label, '的 PNG 头信息无效');
  }
  return Object.freeze({ size: bytes.length, sha256: sha256(bytes), width, height });
};
