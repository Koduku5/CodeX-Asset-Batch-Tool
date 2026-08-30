import { createHash } from 'node:crypto';

export const IMAGE_GROUP_ID_PATTERN = /^grp-[a-f0-9]{64}$/u;

export const makePrimaryImageGroupId = (assetKey) => (
  `grp-${createHash('sha256').update('primary').update('\0').update(assetKey).digest('hex')}`
);
