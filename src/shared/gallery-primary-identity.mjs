import { createHash } from 'node:crypto';

export const makePrimaryImageGroupId = (assetKey) => (
  `grp-${createHash('sha256').update('primary').update('\0').update(assetKey).digest('hex')}`
);
