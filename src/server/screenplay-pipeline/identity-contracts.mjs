import { isDeepStrictEqual } from 'node:util';

export const IDENTITY_REVIEW_REASONS = Object.freeze([
  'identity', 'visual_form', 'category', 'name', 'production_qualification'
]);

export const exactKeys = (value, keys) => value && typeof value === 'object'
  && !Array.isArray(value)
  && Object.keys(value).sort().join('\0') === [...keys].sort().join('\0');

export const sameJson = (left, right) => isDeepStrictEqual(left, right);
