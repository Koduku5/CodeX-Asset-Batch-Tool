import { lstat, readFile, readdir } from 'node:fs/promises';

import { fail } from './contracts.mjs';

export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
export const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
export const UUID_REVISION_FILE_PATTERN = /^([0-9a-f-]{36})\.json$/u;
export const IMMUTABLE_JSON_MAX_BYTES = 64 * 1024 * 1024;

export const readBoundedImmutableJson = async (target, {
  errorCode,
  label,
  maxBytes = IMMUTABLE_JSON_MAX_BYTES
}) => {
  const info = await lstat(target);
  if (!info.isFile() || info.isSymbolicLink() || info.size < 1 || info.size > maxBytes) {
    fail(errorCode, `${label}不是有界普通文件`);
  }
  try {
    return JSON.parse(await readFile(target, 'utf8'));
  } catch (error) {
    fail(errorCode, `${label}无法解析`, error);
  }
};

export const findOperationRevision = async ({
  revisionsRoot,
  operationId,
  readRevision,
  identityOf,
  conflictCode,
  conflictMessage
}) => {
  const entries = await readdir(revisionsRoot, { withFileTypes: true });
  let found = null;
  for (const entry of entries) {
    const match = entry.isFile() ? UUID_REVISION_FILE_PATTERN.exec(entry.name) : null;
    if (!match) continue;
    const revision = await readRevision(match[1]);
    if (revision.operationId !== operationId) continue;
    if (found !== null && identityOf(found) !== identityOf(revision)) {
      fail(conflictCode, conflictMessage);
    }
    found = revision;
  }
  return found;
};
